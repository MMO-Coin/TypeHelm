# P1 coverage and recovery audit

Run `pnpm history:integration` from the workspace root for the six scenarios below. The ten tests use offline fixtures. Run `pnpm history:audit` for the complete history and observer suites, including the same integration tests, type checks, package isolation, installed consumer and documentation examples.

## Integration evidence

| Scenario | What the test established |
| --- | --- |
| A. [Complete window](test/p1-scale.test.ts) | All 10,000 signed records passed the default policy. A fresh session restored the same summary, found no gaps and retained the checkpoint on a redundant commit. |
| B. [Scattered gaps](test/p1-scale.test.ts) | One manifest indexed 100,000 records across ten partitions. The first pass verified 90,000 records. After reopening each partition, the reader verified only the 10,000 outstanding positions. A final restore found all 100,000 ready. |
| C. [Incomplete history](test/p1-integration.test.ts) | An unresolved slot between a verified prefix and a proven empty slot kept the total unknown. A known record with only one responding provider stayed blocked until a second provider supplied matching evidence. |
| D. [Replay](test/p1-integration.test.ts) | Two seeded orders, raw and compressed archives, different restart points and two retries per batch produced the same per-record operation IDs and final coverage cursor. |
| E. [Conflicting execution](test/p1-integration.test.ts) | A late contradiction reopened one of three ready positions. The dispute survived a restart and a later agreeing response. The other two positions stayed ready. |
| F. [Partition boundaries](test/p1-integration.test.ts) | A 300 million position window used 10,000 logical partitions. Five selected partitions round-tripped sparse and dense segments with one resident segment. Every restored offset matched the interval index. Retrieval alone left verification pending. |

The scale fixtures generate unique signed messages and two local RPC clients in distinct mock provider groups. They use 250 records per batch, four verification workers, a 32 MiB in-flight budget, a 4 MiB checkpoint cap and room for 100,000 indexed identities. Those settings apply only to the fixtures. The tests keep the manifest index and checkpoint store in memory. They measure correctness. They do not establish production memory requirements, throughput or independence of real providers.

## Finding

The chunk reader rejected authentic observations for a null block, a pruned slot and a slot above the finalized tip. The RPC reader had returned these observations without recording their origin. The [reader](src/rpc.ts) now registers them through the same path as other responses. A gap contributes no vote for inclusion or execution. The integration tests reproduced all three failures before the fix and check that copied observations still fail validation.

## Related checks

The [interval properties](test/intervals-properties.test.ts), [bitmap tests](test/bitmap.test.ts) and [representation checks](test/representation-equivalence.test.ts) cover conversions and repeated updates. [Filesystem tests](test/filesystem-store.test.ts) cover process termination around publication. [Recovery restarts](test/recovery-restart.test.ts) and [concurrent sessions](test/recovery-concurrency.test.ts) cover interrupted reads, lost acknowledgements and stale writers. The [coverage guide](../../docs/historical-coverage.md) explains checkpoint authentication and host responsibilities.

## Local regression results

The following checks ran on Windows x64 with Node 24.14.1 on 2026-12-29. The integration and focused tests overlap the larger suites.

| Check | Result |
| --- | --- |
| `pnpm history:integration` | 10 passed in two files |
| `pnpm history:audit` | 896 history and 23 observer tests passed. Both packages passed formatting, builds and type checks. |
| `pnpm history:examples` | Three valid signatures, one expected execution dispute and no new commits on exact replay |
| `pnpm exec vitest run test/client/transaction- test/cli/release-check.test.ts` | 229 passed |
| `pnpm --filter @typehelm/inspect test` | 121 passed |
| `pnpm exec tsc -p <project> --noEmit` | Root, test and example projects passed |
| `node scripts/release-manifest.ts --check test/golden/binaries.json` | All 22 builds matched the reference after compiling the workspace |

The Windows client and CLI run had 822 passes, 21 failures and 20 skips. The same 20 test failures and 25 suite load failures from H1.8 remained. The additional failure was a Windows rename permission error during concurrent first builds. That case passed on an isolated rerun. The other core directories had 489 passes and 162 suites that could not load. All 187 suite load failures involved the missing Windows LiteSVM binding.

### Linux cross-check

An isolated Ubuntu copy used Node 24.24.0 and a frozen lockfile. The history and observer suites passed again (896 and 23 tests). The generated client runtime passed all 10 tests and Proof-F1 passed all 11.

`pnpm test:core --maxWorkers=4` reported 3,253 passes, 45 skips and two failures in `test/cli/repository.test.ts`. The README chart check passed on rerun after copying the missing benchmark CSV into the test directory. The remaining check found three stale line counts in `docs/audit.md`. The differences match existing workspace edits to the compiler, client generator and language declarations. This change leaves those files and the recorded counts untouched.
