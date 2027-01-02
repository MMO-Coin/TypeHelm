# Qualify a local SDK candidate

Use Node 24, locked dependencies and the strict SBF toolchain on Linux or WSL. Build the CLI and run `pnpm qualify:production` from the repository root. The command checks the frozen contracts, TypeScript, public SDK tests, failure recovery, local benchmarks and a freshly packed archive. It uses temporary projects and never publishes. First-time installs may need npm registry access.

The installed consumer checks all 14 original entries plus `execution/node` and `execution/wallet`. The root DSL intentionally rejects execution in Node. The check verifies that error and imports the runtime modules. It also checks private subpath rejection and bundles the wallet consumer without SQLite. The starter checks cover the original three templates and eight application projects, including legacy CLI parity for the original templates.

## Additional release checks

Run these on hosts with the matching prerequisites and retain their reports with the candidate.

- Run `pnpm test:execution-browser` with installed Chromium, Firefox and WebKit.
- Run both [controlled validator comparisons](production-benchmarks.md) with the pinned archives.
- Run `pnpm audit --prod` against the current registry.
- Run the [private MMO workloads](mmo-workloads.md) in isolation. Keep the application source outside the archive. Review the existing layout differences and oracle instruction constraints separately.

Stop on a missing check, an unresolved recovery failure or an unexplained controlled regression. A successful local candidate does not authorize a migration, tag, registry publication or mainnet deployment. Review the [security boundaries](execution-security.md) and [migration guide](execution-migration.md) before enabling traffic.
