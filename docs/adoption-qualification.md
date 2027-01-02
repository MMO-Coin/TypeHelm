# Qualify the installed execution SDK

Use a Linux or WSL checkout with Node 24, the locked dependencies and the [local build prerequisites](production-qualification.md). From the repository root run

```sh
pnpm qualify:adoption
```

The full run builds the SDK, checks TypeScript and generated documentation, verifies the previous SDK contracts, runs execution and proof regressions and exercises the original and expanded failure schedules. It then packs one local archive and installs it with npm in a fresh project. The package step checks the archive contents, installed declarations and runtime imports, including both CLI names. The compiler DSL deliberately rejects runtime evaluation.

The consumer builds a wallet bundle with a guard against Node storage imports. It compiles documentation examples, runs the MMO adapter and exercises the migration and rollback cases on both transaction versions. It creates three program templates and eight application starters. It compares the program binaries with their legacy TypeSOL builds and repeats the counter build after `npm ci`.

Each invocation creates a new directory under `target`. Pass `--output /absolute/directory` to choose another parent. Keep the tarball with its `qualification.json`. The report records the archive SHA-256 and SHA-512, npm integrity, file count, tested templates, examples and rehearsal results. An archive without a passing report is unqualified. No command publishes the package or changes its version.

## Repeat the package check

After building and checking the source separately, use `pnpm qualify:adoption --package-only` to run the compatibility and installed checks on that build. To test an existing trusted archive directly, run `pnpm test:package /absolute/path/to/candidate.tgz`. These commands install npm dependencies. For an offline run, populate the npm cache in advance and set `npm_config_offline=true`.

## Include the private application

Use a trusted MMO source directory with the current compiler guards. The harness copies source files to a disposable directory. It builds nine programs with the installed compiler and runs the integration suite, AMM vectors and both rehearsal commands against the same installation. No private source enters the tarball.

```sh
TYPEHELM_MMO_TSC=/absolute/path/to/typescript/lib/tsc.js \
  pnpm qualify:adoption --mmo-root /absolute/path/to/MMO-Liquidity
```

The optional compiler path adds a TypeScript 5.9.3 check of the consumer, adapter, rehearsal scripts and documentation examples. Check the report for `typescript59` and `native` before citing either result. The portable exercise runs without the private checkout.

Browser restarts, sustained benchmarks and matched validator comparisons have their own [qualification commands](adoption-benchmarks.md). Review [security checks](adoption-security.md) and the [rollback procedure](mmo-rollback.md) before enabling a writer.
