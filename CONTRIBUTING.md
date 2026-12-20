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

TypeHelm is in beta. GitHub prereleases and npm publication are separate steps.
Use the [local setup](README.md#try-the-compiler) to test changes. Keep the historical TypeSOL records
in `releases/` and locks in `docker/deps/` intact so older builds remain reproducible.

## Preparing a TypeHelm release

The first beta is `@typehelm/cli@0.52.0-beta.1`. Run the checks on Linux or WSL with the Node and pnpm
versions listed in [Setup](#setup). The checker reads a clean copy of the commit, so commit changes before testing a candidate.

```sh
pnpm release:check 0.52.0-beta.1 --candidate --out out/candidate
(cd out/candidate && sha256sum -c typehelm-cli-0.52.0-beta.1.tgz.sha256)
pnpm test:package out/candidate/typehelm-cli-0.52.0-beta.1.tgz
```

The command builds and lints `HEAD`, installs the locked CLI dependencies in a temporary directory and
checks the files inside the npm tarball. It prints the path and integrity hash. It leaves Git tags,
release records and npm untouched. Use `--out <directory>` to choose where the tarball goes.

For a GitHub prerelease, tag the tested commit as `v<version>`. Check that the tag resolves to the commit
printed by the checker. Attach the tested archive and its SHA-256 checksum to the prerelease. If the
archive has `private: true`, install it from disk and keep the installation available to starter projects.

For a new version, update `package.json`, both version fields in `docker/typehelm.lock.json` and the
`## <version> - YYYY-MM-DD` heading in `CHANGELOG.md`. Run `pnpm release:check <version> --lock` to
generate `docker/deps/typehelm/<version>.lock.json`. This lock covers the full CLI. The native Docker
compiler uses the smaller TypeScript lock. Keep upstream versions and records separate.

Keep the package private until the maintainers confirm npm scope access and approve publication.
For a prerelease, keep the npm tag set to `next`. For a stable release, set it to `latest`.
If the GitHub tag already exists for a private package, use a new version for npm. Never move a release tag.
After approval, remove the private flag and run the full Linux suite before tagging the release commit
as `v<version>`. Run `pnpm release:check <version>` to build from the tag and write the record under
`releases/typehelm/`. Check the archive with `pnpm release:check <version> --verify --tarball <path>`.
After publication, use `--verify --registry` to compare the registry hashes. The checker never publishes.
