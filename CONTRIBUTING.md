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
- For changes to generated code or the runtime, run [both benchmarks](docs/testing.md#benchmarks)
  before and after the change. Include the difference in the pull request. To refresh the table, charts and
  measurement file, run `node scripts/readme-bench.ts ../benchmarks/results.json --typehelm "$(git -C ../benchmarks rev-parse HEAD)"`
  from the TypeHelm checkout. Both runs must use the same committed compiler. Verify the output with
  `node scripts/readme-bench.ts --check`.

## Releases

GitHub releases and npm publication are separate steps.
Use the [local setup](README.md#try-the-compiler) to test changes. Keep the historical TypeSOL records
in `releases/` and locks in `docker/deps/` intact so older builds remain reproducible.

## Preparing a TypeHelm release

Run `pnpm release:preflight` on Linux x64 or WSL2 from a clean, committed checkout with full history.
Use the versions in [Setup](#setup), a running Docker daemon, the tested Solana tools and all
[test fixtures](docs/testing.md), including Anchor twins and Percolator v16. The command needs registry
access for the dependency audits and installs. It does not publish or create tags.

The preflight checks the frozen install, generated docs and candidate archive, tests fresh starters under
both CLI names, compares golden builds and runs every tracked test file. Missing fixtures, skipped tests
and high or critical dependency findings fail the run. Set `FUZZ_SEED` to repeat a specific run.
Percolator v16 runs one file at a time by default. On larger machines set `TYPEHELM_V16_WORKERS` to 2, 3 or 4.
Each run uses a new directory under `out/candidate/`. Only a successful run writes `verification.json`.
Review the output for private data. Attach the summary, verified archive, checksum, `manifest.json`
and `binary-diff.txt` to the release. Keep raw logs and keys private.

For an archive-only check during development, use the version in the committed package manifest.

```sh
version=$(node -p 'require("./package.json").version')
pnpm release:check "$version" --candidate --out out/candidate
(cd out/candidate && sha256sum -c "typehelm-cli-$version.tgz.sha256")
pnpm test:package "out/candidate/typehelm-cli-$version.tgz"
```

The command builds and lints `HEAD`, installs the locked CLI dependencies in a temporary directory and
checks the files inside the npm tarball. It prints the path and integrity hash. It leaves Git tags,
release records and npm untouched. Use `--out <directory>` to choose where the tarball goes.

For a GitHub release, tag the tested commit as `v<version>`. Check that the tag resolves to the commit
printed by the checker. Attach the tested archive and its SHA-256 checksum to the release. If the
archive has `private: true`, install it from disk and keep the installation available to starter projects.

For a new version, update `package.json`, both version fields in `docker/typehelm.lock.json` and the
`## <version> - YYYY-MM-DD` heading in `CHANGELOG.md`. Run `pnpm release:check <version> --lock` to
generate `docker/deps/typehelm/<version>.lock.json`. This lock covers the full CLI. The native Docker
compiler uses the smaller TypeScript lock. Keep upstream versions and records separate.

Publish only after maintainer approval. Keep the previous working version available for rollback.
For a prerelease, keep the npm tag set to `next`. For a stable release, set it to `latest`.
If the GitHub tag already exists for a private package, use a new version for npm. Never move a release tag.
Run the full Linux preflight before tagging the release commit
as `v<version>`. Run `pnpm release:check <version>` to build from the tag and write the record under
`releases/typehelm/`. Check the archive with `pnpm release:check <version> --verify --tarball <path>`.
After publication, use `--verify --registry` to compare the registry hashes. The checker never publishes.

Check `npm view @typehelm/cli dist-tags` before and after publication. Record the previous version of the
tag you change. If a rollback is needed, first verify the old release record and get maintainer approval.
Run `npm dist-tag add @typehelm/cli@<previous-version> latest` for the stable channel or use `next` for
prereleases. Check the tags again. Users who pinned a version need to restore their previous lockfile.
Keep the old artifacts and Git tags available.

Before the final preflight, update the version pins in the README, migration guide, troubleshooting guide and
`scripts/playground.ts`. Run `pnpm playground:build` and `node scripts/llms.ts` to refresh the downloads and docs.
Use `pnpm playground:export` to produce `out/TypeHelm.html` for the GitHub release. After npm publication,
install the downloaded projects in clean directories and rerun their tests.
