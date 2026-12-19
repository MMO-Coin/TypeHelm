# Contributing to TypeHelm

Read [docs/architecture.md](docs/architecture.md) first: it maps the compiler and explains how to add a built-in,
a constraint or an error code.

## Setup

- Node.js 22.18+ for development (the scripts run `.ts` files directly; the CLI itself needs 22.12+) and
  pnpm (`corepack enable`).
- The Agave CLI with platform-tools: the commands in the README's Quick start (the Agave installer, the `PATH` line,
  then `cargo-build-sbf --install-only --force-tools-install --tools-version v1.52`; on Linux arm64, the commands in
  its Requirements).
- `pnpm install && pnpm build && pnpm test`.
- Optional: `pnpm fetch:programs` (`scripts/fetch-programs.sh`: the third-party binaries the repository does not keep,
  among them the Metaplex programs, Kamino's and JupLend's programs for the Marginfi venue tests, and Meteora DBC with
  the programs its migrations call; the tests that need one skip without it, and fail instead under
  `CI_REQUIRE_ALL=programs`),
  `pnpm build:twins` (Anchor twins for the differential tests; needs Rust + Anchor 1.0.2).

## Before a pull request

- `pnpm typecheck` and `pnpm test` pass; new behaviour has a test (a fixture under `test/fixtures/` run in LiteSVM,
  or a diagnostic case in `test/language/diagnostics.test.ts`).
- Changes to generated C: review `UPDATE_GOLDEN=1 pnpm test test/language/diagnostics.test.ts` output before committing it.
- Changes touching funds-related checks: add a negative test (the attack fails, with the expected error code).
- A language change that lets a PARTIAL port of program-examples get closer to the original: update the port
  and its row in [showcase/program-examples/README.md](showcase/program-examples/README.md).
- `pnpm smoke` against a local validator (`scripts/localnet.sh`) for changes to CPIs, deploy or IDL tooling.
- Changes to generated code or the runtime: measure them with [typesol-lang/benchmarks](https://github.com/typesol-lang/benchmarks)
  pointed at your checkout (`TYPESOL_REPO=<checkout> node run.ts` and `node official.ts`, after `pnpm build`), before
  and after, and put the difference in the pull request. When numbers move, refresh the README chart and table in the
  same change: `node scripts/readme-bench.ts <benchmarks>/results.json`.

## Releases

TypeHelm is in development. The package is marked private to prevent an accidental npm release.
Use the [local setup](README.md#try-the-compiler) to test changes. The existing release records and
Docker dependency locks describe TypeSOL packages. Keep those files intact so older builds remain reproducible.

## Preparing a TypeHelm release

Use a new version that does not collide with a recorded TypeSOL release. Keep the package private until the
maintainers confirm the npm scope and approve publication. Generate the lock with
`node scripts/release-check.ts <version> --lock` and commit it with the release changes. Run the full Linux
suite before tagging. From the tag, run `node scripts/release-check.ts <version> --tests` to pack the CLI
and write its record under `releases/typehelm/`. Check the tarball with `--verify --tarball <path>`.
The script does not publish packages. Upstream records can still be verified with `--verify`.
