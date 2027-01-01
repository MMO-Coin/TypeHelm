# P0 historical verification audit

**Result on 2026-12-29** • The history and observer checks passed locally on Windows x64 with Node 24.14.1. The wider client and CLI suite still has the same failures as the H0.15 baseline. This report covers the working tree and the checks below. It provides no independent security certification or deployment approval.

## Reproduce the checks

From the repository root with workspace dependencies installed, run `pnpm history:audit`. It checks formatting and types, builds both packages and runs their tests. The history suite exercises a packed offline consumer. The observer suite runs the signed example in a child process, checks its SQLite results and compiles the SDK snippets against the public declarations.

| Check | Local result |
| --- | --- |
| `pnpm history:lint` and `pnpm history:test` | 457 passed in 21 files |
| `pnpm observer:lint` and `pnpm observer:test` | 23 passed in 3 files |
| `pnpm history:examples` | Three valid signatures, one deliberately disputed execution and zero new commits on exact replay |
| `pnpm history:bench` with `HISTORY_RSS_MIB=128` | All three short workloads stayed below the threshold |
| `pnpm exec vitest run test/client/transaction- test/cli/release-check.test.ts` | 229 passed |
| `pnpm --filter @typehelm/inspect test` | 121 passed |
| `pnpm exec tsc -p <project> --noEmit` | Passed for `tsconfig.json`, `tsconfig.test.json` and `examples/tsconfig.json` |
| `pnpm exec vitest run test/client test/cli` | 720 passed, 20 failed, 20 skipped. Another 25 suites could not load. |

The wider run includes some of the focused tests. Its totals must be read separately. The 33 affected files and 20 failing test names matched the previous run. The missing Windows LiteSVM binding prevented collection in 25 suites. Other failures included unavailable Docker and Solana tooling, Windows symlink and path handling, and existing repository and release checks. A clean wider run remains outstanding.

## Findings and corrections

**Explicit gaps with unknown totals.** A manifest can contain an unavailable range and a separate range with a known missing count. With zero archived rows, the observer previously returned `complete` and exit 0. The regression fixture reproduced this before the fix. The observer now keeps the total unknown, reports three missing records and returns `blocked` with exit 3 on both verification and resume. Reading status reports that same decision. Archive integrity can still match. Existing state files need no migration because the summary reads the saved count.

**Installed documentation.** The wider regression suite caught relative links from the shipped integration guide to private workspace files. The guide now uses repository links for those files. The example tests check the targets in the checkout. The CLI package keeps its existing dependency boundary.

## Evidence by milestone

| Milestone | What was checked | Evidence |
| --- | --- | --- |
| H0.1 | Private ESM package, local source imports, explicit exports and offline installation | [Boundary](test/boundary.test.ts), [exports](test/exports.test.ts), [consumer](test/package.test.ts) |
| H0.2 | Shared contracts, typed errors, integer bounds and host budgets | [Types](test/types.test.ts), [errors](test/errors.test.ts), [limits](test/limits.test.ts) |
| H0.3 | Version-aware transaction IDs, canonical order and immutable identifiers | [Identity](test/identity.test.ts) |
| H0.4 | THID and THRC v1 byte layout, round trips, unsupported fields and malformed frames | [Golden vectors](test/canonical-vectors.test.ts), [round trips](test/canonical-roundtrip.test.ts), [decoder](test/canonical.test.ts) |
| H0.5 | Expected positions, explicit gaps, unresolved offsets, skipped slots and verified empty blocks | [Manifest tests](test/manifest.test.ts), [schema](schemas/v1/manifest.json) |
| H0.6 | Read-only RPC, pinned genesis, finalized tip, parent links and unavailable history | [RPC](test/rpc.test.ts) |
| H0.7 | Legacy, v0 and v1 signatures, program identity, inclusion, execution and strict defaults | [Verification](test/verify.test.ts) |
| H0.8 | Record and byte boundaries, backpressure, cancellation and deterministic output | [Streams](test/stream.test.ts) |
| H0.9 | Exact replay, stale inputs, duplicate commits and abrupt SQLite process exits | [Checkpoints](test/checkpoint.test.ts) |
| H0.10 | THMR v1 roots, promoted leaves, proof indexes, sparse positions and resumed frontiers | [Merkle tests](test/merkle.test.ts), [checkpoints](test/checkpoint.test.ts) |
| H0.11 | THAR v1 pin, canonical ordering, footer, EOF and rollback on invalid input | [Archives](test/archive.test.ts) |
| H0.12 | Deterministic prefix compression, expansion limits, interruption and saved part validation | [Compression](test/compression.test.ts), [recovery](test/recovery.test.ts) |
| H0.13 | Separate executable, archive check, pause, status, resume and atomic findings | [CLI](../observer/test/cli.test.ts), [package](../observer/test/package.test.ts) |
| H0.14 | Distinct operator groups, complete provider snapshots, minority disagreement and replay binding | [SDK](test/verify.test.ts), [observer](../observer/test/cli.test.ts) |
| H0.15 | Corruption, truncation, lost acknowledgements, bounded child processes and the 300 million position sweep | [Adversarial cases](test/adversarial.test.ts), [resource tests](test/bench.test.ts), [measurements](BENCHMARKS.md) |
| H0.16 | Runnable SDK and CLI workflow, public declarations, retained state, SQL results and documentation links | [Example tests](../observer/test/examples.test.ts), [integration guide](../../docs/historical-verification.md) |

## Trust and compatibility limits

- H0.16 changes the observer's final decision for explicit missing records. THID v1, THRC v1, THMR v1, THAR v1, both checkpoint envelopes and SQLite storage retain their existing formats. The history package has no runtime dependencies. The compiler, deployed runtime and transaction builders do not import either package.
- The signed example uses one synthetic block, a fixed expected root and a manifest digest. Local readers simulate consensus and disagreement. The tests do not establish real provider independence, history retention, availability or network performance.
- A proof binds an exact frame to a pinned tree. An archive can match that tree while coverage remains unknown or individual records stay blocked. A checkpoint checksum detects corruption. Retain a trusted head outside SQLite to detect rollback.
- The [H0.15 measurements](BENCHMARKS.md) distinguish one million signed transactions from 300 million coverage positions. This audit repeated the short benchmarks and position sweep. It did not rerun the full signed workload or all 840 matrix cases. RSS thresholds detect overruns after allocation. Hosts must also cap transport buffers, concurrent scans and persistent storage.
- Unsupported transaction formats can be preserved as opaque evidence. A new signature scheme needs its own verifier before those records can satisfy the policy. The application retains control of recovery scheduling, financial dependencies, governance and settlement.
