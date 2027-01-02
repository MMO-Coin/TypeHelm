![TypeHelm by MMO](assets/typehelm.svg)

# TypeHelm

**Write Solana programs in TypeScript.** TypeHelm compiles a subset of TypeScript to native Solana bytecode (SBF).
Each build includes an Anchor-compatible IDL and a typed client for your app.

[typehelm.com](https://typehelm.com/) · [Install with npm](#install-with-npm) · [Quick start](#quick-start) · [Language guide](docs/language.md) · [CLI](docs/cli.md) · [Examples](examples) · [Benchmarks](#numbers) · [Security](SECURITY.md)

[MMO](https://github.com/MMO-Coin) maintains this independent fork of [TypeSOL](https://github.com/typesol-lang/typesol).
The starting point is [TypeSOL 0.51.0](https://github.com/typesol-lang/typesol/releases/tag/v0.51.0).
The compiler and runtime have not had an independent audit. Start with local tests.

<!-- bench:overview -->
<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/benchmarks-mobile-dark.svg">
  <source media="(max-width: 600px)" srcset="assets/readme/benchmarks-mobile-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/benchmarks-dark.svg">
  <img alt="TypeHelm used the fewest compute units on 9 of 9 instructions. TypeHelm 17.8% of Anchor’s CU, 46.5 KB. Pinocchio 22.2% of Anchor’s CU, 71.9 KB. Native Rust 55.4% of Anchor’s CU, 109.4 KB. Anchor 100.0% of Anchor’s CU, 494.8 KB." src="assets/readme/benchmarks-light.svg" width="960">
</picture>
<!-- /bench:overview -->

[How we measured compute and size](#starter-programs) · [SBPF v3 comparison](#tagged-instructions) · [Explore the benchmarks](https://typehelm.com/#benchmarks)

## Try it in your browser

[Download the offline playground](https://github.com/MMO-Coin/TypeHelm/releases/download/v0.61.0/TypeHelm.html) and open the HTML file in your browser.
Replay a counter update or a one-time XP claim in LiteSVM. Compare account values, inspect the IDL and download
the project with its test. The offline playground keeps all changes local.

The [MMO XP web demo](https://github.com/MMO-Coin/TypeHelm/tree/main/demo) reads a public player on Solana devnet.
Inspect the [100 XP claim](https://explorer.solana.com/tx/2nKBYbxnPF1mc87WCMvY7drJ9c5coFjgRqjiSZXejB7vzbzLm7rsVwxEZ39kB2NE8Q9bHP8xsuBV9vVDEKAaMxBu?cluster=devnet)
or simulate a second claim with the generated TypeScript client. You need no wallet. XP has no token value.

To compile your own edits, run `pnpm playground` after
[building the checkout](#try-the-compiler) with the [native tools](#quick-start) installed.

## Install with npm

[TypeHelm 0.61.0 on npm](https://www.npmjs.com/package/@typehelm/cli/v/0.61.0) · [GitHub release and checksum](https://github.com/MMO-Coin/TypeHelm/releases/tag/v0.61.0)

Start a Solana program with Node.js 22.12 or later.

```sh
npm create typehelm@latest
```

The wizard installs dependencies and checks your program if you choose to install.
You can also [plan transactions](#plan-a-transaction) in your client before signing.
The compiler still targets SBPF v0 by default. To use v3 locally or in Docker, pass `--sbpf v3`.
Existing TypeSOL projects can keep their imports, `typesol.json` and CLI commands.

**Upgrading from 0.53.0?** Version 0.54.0 fixes SBPF v3 wide multiplication and shifts in native
and Docker builds. If your program uses these operations, including `mulDiv` or `mulDivCeil`,
rebuild it and rerun its execution tests. Updating the CLI leaves deployed binaries unchanged.

For a **new project**, follow the [quick start](#quick-start). The starter includes the compiler and a LiteSVM test.
If your project already imports `typesol`, use the [TypeSOL instructions](#existing-typesol-projects).

For an **existing TypeHelm project**, run these commands in the directory that contains `package.json`.
The CLI requires Node.js 22.12 or later.

```sh
npm install --save-dev --save-exact typehelm@npm:@typehelm/cli@0.61.0
npx --no-install typehelm --version
```

The npm package is `@typehelm/cli`. The alias lets your code import from `"typehelm"` and `"typehelm/testing"`.
For local program tests, install the optional peer dependency with `npm install -D litesvm@1.6.1`.

For [proof planning and verification](docs/proof-architecture.md), install `npm install @noble/hashes@^2.4.0`
and import from `@typehelm/cli/proofs`. The [route guide](docs/proof-planning.md) compares direct
claims, shared checkpoints and resumable sessions on v0 and v1.

Use [`@typehelm/cli/execution`](docs/execution-architecture.md) with the same hash peer to review each claim step,
persist progress and reconcile interrupted sends. See the [recovery guide](docs/execution-recovery.md) before retrying.

For ordinary transactions, [bind a business operation](docs/execution-migration.md) before the first wallet review.
Use `@typehelm/cli/execution/node` for SQLite and keepers or `@typehelm/cli/execution/wallet` for browser wallets.
The [operations guide](docs/execution-operations.md) explains how to inspect pending sends and disputed receipts.
For an MMO integration, follow the [SDK migration guide](docs/adoption-migration.md), then
[test the packed candidate](docs/adoption-qualification.md) before switching writers.
Use the [troubleshooting guide](docs/adoption-troubleshooting.md) if recovery stalls.
See the [qualification checklist](docs/production-qualification.md) for local checks and limitations.

## Run a full-stack app

Choose an [application starter](docs/applications.md) to try a token launchpad, staking, an NFT marketplace,
an AMM, vesting, a DAO, a payment gateway or gaming rewards. Each app runs a compiled Solana program in LiteSVM
and uses its generated TypeScript client. Use Linux, macOS or WSL2.

```sh
npm create typehelm@latest my-shop -- --yes --template payment-gateway
cd my-shop
npx --no-install typehelm doctor --fix
npm test
npm run dev
```

Open http://127.0.0.1:4173 and pay the invoice with the demo wallet. Try paying again to see the program
reject a duplicate. All balances are local. These examples have not been audited for use with real funds.

## Review and fuzz a program locally

In a new TypeHelm 0.61.0 starter, run `npm run audit` to review account declarations, then
`npm run fuzz -- --seed 42 --runs 32` to check instruction encoding and run the starter's properties in LiteSVM.
For example, the vault test checks that deposits and withdrawals leave the expected balance, including rent.
See [local program checks](docs/cli.md#local-program-checks) for custom programs, replay steps and coverage limits.

## Run Dev Studio locally

In a new starter, run `npm run studio`. In an existing project with TypeHelm 0.61.0 and LiteSVM installed, run
`npx --no-install typehelm dev`. Open
http://127.0.0.1:4174. Select an instruction and run it in LiteSVM. Inspect the account changes, logs
and compute units, then edit the program and save. Studio rebuilds the program and keeps compatible ledger state.
See [Dev Studio](docs/cli.md#dev-studio) for a counter walkthrough and the optional test runner.

## Find a program error

In VS Code, [download the TypeHelm extension](https://github.com/MMO-Coin/TypeHelm/releases/download/vscode-v0.2.0/typehelm-0.2.0.vsix)
and run **Extensions: Install from VSIX**. Open a trusted project and press Ctrl+. (Cmd+. on macOS)
on a compiler error to see [available fixes](packages/vscode/README.md).
Use the editor toolbar to build your project, run its Vitest suite (including LiteSVM tests)
and jump to a failed assertion. On Windows, open the project in WSL for native LiteSVM.

Run `npx --no-install typehelm check --debug` to see the source around each error and suggested edits.
To inspect a failed transaction, save its log messages one per line and run
`npx --no-install typehelm debug logs.txt --idl target/counter/counter.json` with your program’s IDL.
The [debugger](docs/cli.md#debugging-saved-logs) works offline.

## Plan a transaction

Pass your RPC connection, fee payer and existing instructions to the planner. This example
simulates the transaction and caps its priority fee at 1,000 lamports. It never signs or sends.

```ts
import { optimizeTransaction } from "typehelm/compute";

const plan = await optimizeTransaction(rpc, payer, instructions, {
  microLamportsPerCU: 10_000n,
  maxPriorityFeeLamports: 1_000n,
});
console.log(plan.unitLimit, plan.priorityFeeLamports, plan.transactionFeeLamports);
```

If you installed the scoped package directly, import from `@typehelm/cli/compute`.
The priority cap excludes the base fee and any Jito tip. Simulation reveals your
instructions to the RPC provider. Use a provider you trust.

The [client guide](docs/client.md#set-a-compute-budget-before-signing) covers batching,
lookup tables and fee limits. For swaps, see [Orca and Raydium routes](docs/client.md#discover-liquidity-and-compare-three-way-splits),
[preflight checks](docs/client.md#protect-a-swap-before-signing) and [optional Jito delivery](docs/client.md#submit-a-swap-through-jito).

## Try the compiler

To check the CLI version without adding it to a project, run

```sh
npm exec --yes --package=@typehelm/cli@0.61.0 -- typehelm --version
```

For compiler development, build the source with Node.js 22.18 or later and pnpm. You can check a program and inspect the generated C before installing the Solana toolchain.

```sh
git clone https://github.com/MMO-Coin/TypeHelm.git
cd TypeHelm
pnpm install --frozen-lockfile
pnpm build
node dist/bin.js check examples/counter.ts
node dist/bin.js emit-c examples/counter.ts
```

Here is the increment instruction from the [counter example](examples/counter.ts).
The compiler checks the signature and account permissions. The program checks who can change the counter.

```ts
export function increment(authority: Signer, counter: Mut<Counter>, by: u64): void {
  require(counter.authority === authority.key, CounterError.Unauthorized);
  counter.count += by;
}
```

## Quick start

Run `npm create typehelm@latest` and choose a counter, a SOL vault or an SPL token escrow.
Accept the dependency install, enter the new folder and run `npm run build`. In a terminal, TypeHelm uses
your existing compiler first. If it's missing, TypeHelm can install a verified SDK in your user cache or
use local Docker. For LiteSVM tests, run `npx --no-install typehelm doctor --fix` and then `npm test`.
On Windows, use WSL2 for LiteSVM. See [project creation](docs/cli.md#typehelm-create) for scripting options.
See [automatic compiler setup](docs/cli.md#automatic-compiler-setup) for download sizes and offline options.

**Manual setup**. To manage the SDK yourself, install Agave 3.1.10 and platform-tools v1.52.
These commands cover macOS and Linux x86_64. On Windows use WSL2. For Linux arm64 see [Requirements](#requirements).

```sh
sh -c "$(curl -sSfL https://release.anza.xyz/v3.1.10/install)"
# The installer adds this line to ~/.profile for new shells, and this shell needs it now:
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
# Once: this downloads the platform-tools, about 0.5 GB and up to 1.6 GB unpacked, and prints nothing for a minute or two:
cargo-build-sbf --install-only --force-tools-install --tools-version v1.52
```

Create a counter project in a new directory.

```sh
npm exec --yes --package=@typehelm/cli@0.61.0 -- typehelm init my-app --name counter
cd my-app
npm install
npx --no-install typehelm check
npm test
```

The starter pins `typehelm` to the same CLI version through an npm alias.
To work from source, run `node dist/bin.js init ../my-app --name counter` from the built checkout instead.
That starter links to your checkout, so keep both directories together.
To try a different example, pass `--template escrow` or `--template vault` to `init`.
Add `--no-agent-files` to skip the editor agent rules and MCP configuration.

`npm test` builds the program and runs the tests locally. Look in `target/counter/` for the compiled
`.so`, IDL, TypeScript client, generated C and build manifest. Back up the program keypair in `target/deploy/` privately.

### Work with an AI coding agent

[Connect Codex, Claude Code or Cursor](docs/ai.md) to check TypeScript and inspect the IDL. In a trusted project, run `npx --no-install typehelm mcp --config codex --project --allow-tests` to print the settings for generation, compilation, local tests and log debugging. Replace `codex` with `claude` or `cursor` for your client. Review tests before enabling them. They run with your permissions.

### Build the counter for SBPF v3

With Docker running, use these commands inside the starter project. Docker supplies the SDK and LLVM.
Verification reads the target from the binary.

```sh
npx --no-install typehelm build --docker --sbpf v3
npx --no-install typehelm verify counter target/counter/counter.so --docker
```

For a local build, follow the [v3 setup guide](docs/cli.md#with-a-local-sdk).

## Existing TypeSOL projects

To keep `typesol.json`, the `typesol` command and imports such as `"typesol/testing"`, install the same CLI under the legacy name.
Choose one compiler alias per project so the two installations do not compete for the same CLI commands.

```sh
npm install --save-dev --save-exact typesol@npm:@typehelm/cli@0.61.0
npx --no-install typesol check
```

New projects use `typehelm.json` and import from `"typehelm"`. Keep one config file per project.
See the [migration guide](docs/migration.md) for changes to generated files and environment variables.

The runtime, IDL marker, environment variables and release records keep their upstream names for compatibility.
Docker runs this checkout's native TypeHelm compiler. Both `typehelm build --docker` and
`typehelm verify --docker` read `"typehelm"` and `"typesol"` imports directly, even in the same program.
For an older deployment, see [reproducing a TypeSOL build](docs/cli.md#build---docker-and-verify---docker).

## Historical verification

Use the [history SDK and independent observer](docs/historical-verification.md) to check archived transactions against finalized evidence and resume a scan from SQLite. Both are private workspace packages. Run `pnpm history:examples` from a source checkout to try the offline example.

## Status

TypeHelm is experimental. The compiler and runtime have no independent audit. Review the
[security model](docs/security-model.md) and [security policy](SECURITY.md) before deploying.

TypeSOL's maintainers reviewed earlier compiler releases. The two latest, of 0.43.0 and 0.44.0 in
November 2026, found defects fixed by 0.44.1. Programs built before 0.44.1 should be rebuilt.
Versions 0.45.0 through 0.51.0 have had no security review. See the [review history](docs/audit.md).

## How it works

```
counter.ts ─▶ tsc typecheck ─▶ subset check ─▶ C + typesol_rt.h ─▶ clang -target sbf ─▶ counter.so
                                      └────────────────────────────────────────────────▶ counter.json (Anchor IDL)
```

1. **Typecheck.** The TypeScript compiler checks your code against [`lib/typesol.d.ts`](lib/typesol.d.ts), which
   declares every TypeHelm type and built-in.
2. **Subset check.** TypeHelm rejects anything outside the language (floats, classes, `any`, foreign imports)
   with a `file:line:col` diagnostic, and a hint for the usual first mistakes. Nothing is half-supported.
3. **Lower.** Instruction bodies become C. Account validation, checked arithmetic, Borsh encoding and CPI plumbing
   come from [`runtime/typesol_rt.h`](runtime/typesol_rt.h).
4. **Build.** Agave platform-tools compile and link the `.so`. The default is SBPF v0. Select v1 or v2 with
   `--sbpf`. For [SBPF v3](docs/cli.md#sbpf-v3), use Anza LLVM v1.56 or the pinned Docker image.

Runtime failures point back to your source: `Error 6000 Unauthorized (counter.ts:25)`, or
`TypeSOL: arithmetic overflow (vault.ts:44)`.

## What you can write

| | |
| --- | --- |
| **Accounts** | `Signer`, `Account<T>`, `Mut<T>`, `Init<T>`, `InitIfNeeded<T>` (PDAs or keypair accounts, with Anchor's `space`; mints, token accounts and associated token accounts), `Zeroed<T>` (up to 10 MiB), optional accounts (`A \| null`), token accounts and mints, `SystemAccount`, programs, sysvars, and account groups (Anchor's composite accounts) |
| **Constraints** | `HasOne`, `Seeds` (also from account fields and under another program; `pdaBump` like `ctx.bumps`), `CloseTo`, `Ata`, `Address`, `Owner`, `Executable`. They are checked before the body runs and recorded in the IDL, and take your own error as Anchor's `@ ErrorCode.X` does |
| **Data** | `u8`…`u128`, `i8`…`i128`, `u256` (for computation), `f64` (as its bits, in events and accounts), `boolean`, `Pubkey`, `Hash`, nested structs, `FixedArray`, `FixedString`, `Option`, unit enums, data enums (discriminated unions), type aliases (`type Price = u64`), `Vec` that resizes its account, `FixedVec` lists anywhere, and Anchor's own byte layout (`@layout borsh`) to take over existing Anchor accounts and to pass, return and emit structs with String / Vec / Option fields as Anchor does |
| **Control flow** | `if`, `for`, `for … of`, `while`, `switch` (with narrowing on data enums), ternaries, `??`, destructuring, helper functions (returning structs too, changing the caller's structs and lists through `Inout<T>`, arrow functions, closures, function arguments, generics, functions chosen at run time), list callbacks (`some`, `find`, `reduce`, …, with `map` / `filter` chains that store nothing) across multiple files |
| **CPIs** | System, SPL Token, Token-2022 (including extension reads, metadata and token groups), ATA, Memo, Stake, Metaplex Token Metadata, Core, Bubblegum. Generic `invoke` with PDA signing (one or several PDAs per call), return data, and typed bindings generated from any Anchor IDL (`typehelm cpi`) |
| **Events** | `emit` (log-based) and `emitCpi` (Anchor `emit_cpi!`, through a self-CPI) |
| **Crypto & oracles** | `sha256`, `keccak256`, Merkle proofs, Ed25519 and secp256k1 signature checks, Pyth pull oracle, Switchboard feeds and verifiable randomness |
| **Native programs** | a `@fallback` entry over the raw instruction data and accounts by position, Borsh accounts (`loadBorsh`), views of account bytes in place (also at offsets known only at run time) and lib-sokoban's red-black tree over them, byte builders (`pushLE`, `pushBorsh`, …), return data, `closeRaw`, and Rust's panics and overflow messages at the original's source locations |
| **Interfaces** | custom discriminators (`@discriminator`), so a TypeHelm program can be a Token-2022 transfer hook, with extra accounts (ExtraAccountMetaList) |

The [language guide](docs/language.md) explains each construct with a compiled example, and lists every type, check
and built-in.

## Tooling

| Command | What it does |
| --- | --- |
| `typehelm init` | scaffold a project with a program, a LiteSVM test, TypeScript configs and the files AI coding agents read (AGENTS.md, CLAUDE.md, Cursor rules, MCP config) |
| `typehelm new <program>` | add another program and its test to a project |
| `typehelm clone <address…>` | copy mainnet accounts and programs for the tests, loaded by `testProgram` |
| `typehelm build` | compile every program in `typehelm.json`, or a single `.ts` file |
| `typehelm check` | typecheck and subset-check without compiling (every program of the project, or one file); `--json` gives each error's hint as a field |
| `typehelm mcp` | [Connect Codex, Claude Code or Cursor](docs/ai.md) to check source and inspect IDLs. Enable project tools to generate, compile, test and debug programs. |
| `typehelm deploy` | `solana program deploy` with the right program keypair (`--dry-run` prints the commands) |
| `typehelm idl publish` | upload the IDL to the Program Metadata program (canonical when the upgrade authority signs) |
| `typehelm cpi <idl.json>` | generate typed CPI helpers for another program |
| `typehelm client <idl.json>` | generate a typed TypeScript client from an Anchor IDL (`typehelm build` writes one per program) |
| `typehelm port` | a TypeHelm skeleton of an Anchor program from its IDL, keeping discriminators and error codes |
| `typehelm/ts-plugin` | the compiler's errors in the editor as you type, in every file of a program ([docs/cli.md](docs/cli.md#editor)) |
| `typehelm verify` | rebuild from source and compare with the program and IDL on chain (or a dumped `.so`); `--docker` rebuilds in the pinned container |
| `typehelm profile` | compute units per TypeScript line, from a `--profile` build's logs |
| `typehelm emit-c` | print the generated C |

See [docs/cli.md](docs/cli.md). The compiler is also a library:

```ts
import { build } from "typehelm/compiler";

const { soPath, idl } = build("programs/counter.ts", "target/counter", programAddress);
```

Subpath exports: `typehelm/compiler`, `typehelm/workspace`, `typehelm/cpi`, `typehelm/client`, `typehelm/idl`,
`typehelm/profile`, `typehelm/testing`, `typehelm/ts-plugin`.

## Requirements

- Node.js 22.12 or later (the CLI stops with the version it needs on an older one).
- The Agave CLI with platform-tools (see [Quick start](#quick-start)).
- macOS or Linux x86_64 for everything; Linux arm64 to build and test, set up as below (deploying from it needs the
  Solana CLI built from source); on Windows, WSL2.
- Linux arm64: Anza publishes no Agave CLI for it (the installer fails with a 404), but platform-tools has a
  `linux-aarch64` package. With it and the SDK's C files from the x86_64 release (headers and linker script, as the
  `--docker` image takes them), `typehelm build` and LiteSVM tests work (needs `curl` and `bzip2`):

  ```sh
  mkdir -p "$HOME/.local/share/typehelm-sdk/sbf/dependencies/platform-tools"
  # About 215 MB, for the C headers and linker script of the SDK only:
  curl -sSfL https://github.com/anza-xyz/agave/releases/download/v3.1.10/solana-release-x86_64-unknown-linux-gnu.tar.bz2 | tar -xj -C "$HOME/.local/share/typehelm-sdk" --strip-components=3 solana-release/bin/platform-tools-sdk/sbf/c
  # About 515 MB, 1.6 GB unpacked, and quiet for a minute or two:
  curl -sSfL https://github.com/anza-xyz/platform-tools/releases/download/v1.52/platform-tools-linux-aarch64.tar.bz2 | tar -xj -C "$HOME/.local/share/typehelm-sdk/sbf/dependencies/platform-tools"
  touch "$HOME/.local/share/typehelm-sdk/sbf/dependencies/platform-tools-v1.52.md"
  # Add this line to ~/.profile too, for new shells:
  export TYPEHELM_SBF_SDK="$HOME/.local/share/typehelm-sdk/sbf"
  ```

  `typehelm doctor` prints these commands there. Deploying needs the Solana CLI: deploy from macOS or Linux x86_64,
  or build the Agave CLI from source. See [Docker compatibility](docs/cli.md#build---docker-and-verify---docker) for upstream builds.

TypeHelm finds the SDK under `~/.local/share/solana/install/active_release` or next to `cargo-build-sbf` on `PATH`. Set
`TYPEHELM_SBF_SDK` to override the location. See [docs/troubleshooting.md](docs/troubleshooting.md).

## Contributing

Read the [contributor guide](CONTRIBUTING.md) and [compiler architecture](docs/architecture.md).
Include a regression test with each [bug fix](https://github.com/MMO-Coin/TypeHelm/pulls).
For security reports, follow [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE), except the Meteora Dynamic Bonding Curve port: `showcase/mainnet/meteora-dbc/`, its tests
`showcase/test/meteora-dbc*.ts` and their fixtures `showcase/test/fixtures/meteora-dbc/` are subject to the Meteora
Non-commercial Licence ([its text](showcase/mainnet/meteora-dbc/LICENSE.md), [NOTICE](NOTICE)), and none of them is in
the npm package. The runtime and `typehelm/testing` include code ported from MIT and Apache-2.0 projects, and the tests
use third-party program binaries and data that are not in the npm package: see [NOTICE](NOTICE) and
[test/programs/SOURCES.md](test/programs/SOURCES.md).

## Numbers

### SBPF v3 in TypeHelm 0.54.0

The [Phase 38 replay](https://github.com/MMO-Coin/TypeHelm/blob/main/benchmarks/phase12/scale-v3/README.md)
compares two local LiteSVM samples. Each sample has 10,000 successful and 10,000 rejected
calls per operation. The table shows the reference sample with raw inputs and compact errors.

| Measurement | Balanced | Small with vault first | Rootbit |
| --- | ---: | ---: | ---: |
| Successful calculations, mean CU | 124.20 | 125.98 | 139.96 |
| Rejected calculations, mean CU | 48.77 | 49.84 | 58.25 |
| Successful vault coverage, CU | 52 | 49 | 50 |
| Program size, bytes | 8,392 | 8,304 | 8,392 |

The balanced build used fewer CU than Rootbit on all 20,000 successful receipt claims
and 20,000 successful withdrawals in these two samples. The opt-in scale profile requires
a VM that initializes `r0` to zero. The small dispatcher with vault first averaged fewer CU than Rootbit on all 14 operations
for both outcomes in both samples. Rootbit used fewer CU on 4,589 of the 560,000 calls.
Signed transfers run separately. The smaller signed programs generally cost more CU than Rootbit
on success. Check the [security model](docs/security-model.md#sbpf-v3-builds) before enabling
these options. Compute units do not measure network latency or fees.

### Tagged instructions

This comparison uses TypeHelm’s tagged instructions with detailed errors. Rootbit uses raw inputs for
calculations. The bars show mean compute units per call in the reference sample.

<!-- bench:replay -->
<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/replay-mobile-dark.svg">
  <source media="(max-width: 600px)" srcset="assets/readme/replay-mobile-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/replay-dark.svg">
  <img alt="Mean compute units per call for signed transfers and calculations. Successful calls • TypeHelm 3,097.72 and 134.90, Rootbit 3,111.17 and 139.96, Lean-SVM 5,892.83 and 424.88, rattlec 8,180.33 and 706.18. Rejected calls • TypeHelm 1,042.73 and 162.59, Rootbit 970.62 and 58.25, Lean-SVM 2,871.73 and 136.06, rattlec 4,250.16 and 354.75" src="assets/readme/replay-light.svg" width="960">
</picture>

**Successful calls.** TypeHelm used the fewest CU on average for both workloads.

**Rejected calls.** Rootbit used the fewest CU on average for both workloads.

[Reference data](benchmarks/phase12/scale-v3/optimized.csv) · [Compare workloads and error settings](https://typehelm.com/#calls)
<!-- /bench:replay -->

### Published CLI measurements

We also ran the published TypeHelm 0.52.0 and TypeSOL 0.51.0 compilers on the same counter, vault and XP programs.
Both produced identical binaries and used the same compute units on successful and rejected calls.
[See all 20 rounds and reproduce the comparison](docs/testing.md#published-cli-comparison).

### Starter programs

<!-- bench:source -->
[TypeHelm 0.55.0](https://github.com/MMO-Coin/TypeHelm/commit/8888b4a6834394a421a59020d27e9035284e01cc) ran 20 rounds in LiteSVM using the [benchmark harness](https://github.com/typesol-lang/benchmarks/tree/0996d0337a6053c7c9f70110b9e87861c2ac2740). [Measurements and toolchains](docs/benchmarks.json) · [Reproduce the run](docs/testing.md#benchmarks)
<!-- /bench:source -->

We sent identical transactions to four implementations of counter, vault and escrow. All four use the same
instruction encoding, account layout and checks. The harness compares final account state before reporting
mean compute units per call. Lower numbers mean less compute for that instruction.

The chart at the top divides each instruction’s compute units (CU) by Anchor’s for the same instruction,
then takes the geometric mean of those ratios. Binary size is the sum of the three compiled programs.

<!-- bench:table -->
| Instruction | TypeHelm | Pinocchio 0.10 | Native Rust | Anchor 1.0.2 |
| --- | ---: | ---: | ---: | ---: |
| counter.initialize | **1,852** | 3,186 | 4,601 | 6,573 |
| counter.increment | **110** | 113 | 857 | 2,323 |
| vault.open | **1,871** | 3,185 | 4,613 | 6,627 |
| vault.deposit | **1,314** | 1,377 | 2,832 | 4,355 |
| vault.withdraw | **315** | 370 | 1,176 | 3,628 |
| vault.shut | **161** | 167 | 950 | 2,024 |
| escrow.make | **3,590** | 6,179 | 9,240 | 13,304 |
| escrow.take | **3,945** | 4,051 | 8,500 | 14,365 |
| escrow.refund | **2,622** | 2,769 | 5,695 | 8,449 |
| binary, counter / vault / escrow | 11.0 / 14.1 / 21.4 KB | 19.6 / 22.9 / 29.4 KB | 27.9 / 35.0 / 46.5 KB | 145.2 / 158.9 / 190.7 KB |
<!-- /bench:table -->

`initialize`, `open` and `make` include the PDA bump search. The compiler uses SHA-256 and curve-check
syscalls to find the bump. Escrow's `take` makes three cross-program calls. The Pinocchio versions of these
three programs were written for this comparison. Compute costs alone tell you nothing about a program's safety.

### Official Solana examples

<!-- bench:official -->
<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/readme/examples-mobile-dark.svg">
  <source media="(max-width: 600px)" srcset="assets/readme/examples-mobile-light.svg">
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/examples-dark.svg">
  <img alt="TypeHelm used fewer compute units than Pinocchio on 14 of 26 instructions, Native Rust on 26 of 26 instructions, Anchor on 26 of 26 instructions." src="assets/readme/examples-light.svg" width="960">
</picture>

Across 17 programs from `solana-developers/program-examples@de09019`, TypeHelm used fewer compute units than Anchor on 26 of 26 instructions and fewer than native Rust on 26 of 26. Compared with Pinocchio, TypeHelm used fewer on 14 and more on 12 of the 26 instructions measured in both.
<!-- /bench:official -->

The examples differ in the checks they perform. In the Pinocchio versions, favorites, close-account and
program-derived-addresses take the PDA bump from the client. The pda-rent-payer example checks the supplied
bump without finding the canonical one. The increment instruction in program-derived-addresses skips address
and owner checks. In transfer-sol, the code skips the recipient’s System account check and the paying account’s
ownership check in `transfer_sol_with_program`. Run `official.ts` in the harness for per-program notes in `results.json`.

## Upstream results

The mainnet transactions below were made with upstream TypeSOL. The local benchmarks above used LiteSVM.

### On mainnet

The official escrow ([tokens/escrow](https://github.com/solana-developers/program-examples/tree/de090195e4de698e150572c4f886c333323a64a5/tokens/escrow)),
deployed to Solana mainnet-beta in all four versions and called with the same mints, amounts and accounts, one
instruction per transaction. The TypeSOL program was upgraded in place to 0.25.0 on 2026-10-29; the others are as first
deployed on 2026-10-27. Each figure is the compute units of that transaction, linked to Solscan; the lowest per row is
in bold. The TypeSOL program was checked against its source with `typesol verify` (it is the 0.25.0 build, not the
current release) and its IDL is published on chain with `typesol idl publish`; the Pinocchio, native Rust and Anchor
programs are the benchmarks' builds, and this record does not check them byte for byte against those builds.

These four programs are a benchmark record, not a service: the maintainers' own keys made every offer and took or
refunded each one in the runs recorded, so no offer is open and they hold no one's tokens. The TypeSOL one predates
the defects fixed in 0.44.0 and 0.44.1 (see [Status](#status)); its source,
[`showcase/program-examples/tokens/escrow.ts`](showcase/program-examples/tokens/escrow.ts) (the same at 0.25.0, then
`test/ports/tokens/escrow.ts`), uses none of the constructs those defects need: no helper functions, closures,
`Dup<…>` or loaded accounts, seed lists written in place at each call, token wrapper arguments that are plain reads,
and no `transferFee` or `updateExtraAccountMetas`.

| Transaction | TypeSOL | Pinocchio | Native Rust | Anchor |
| --- | ---: | ---: | ---: | ---: |
| make_offer (offer 1) | [29,205](https://solscan.io/tx/4AaenpnDGYmT2JXAm8HuN5D9GkEWLYeqyMNxJq6D9aYk6ssunSwNTigFmZoCJtY7MZ3FFBXLsig8jo1YmjUFVTpX) | [**21,145**](https://solscan.io/tx/3tWjcMQxTja6QjEmAvi1MRF9qCsnPBsAmQNPnd5RcNTwnkkJYmk9JFFnZoJbTAc6MEr2QYQd7KtgPGtaNr3inrCG) | [45,698](https://solscan.io/tx/4AgQzePrXL4f4qYrFQBzE65d8cszpmqSiQVt9yVsAotbrYTnartXuM2g2PFg7VhUGaZpbhfH9jzXgwXdRLXwB7tk) | [38,648](https://solscan.io/tx/4Hm62foYd5hoNqmEfLk51HhVVb5VHa5oTr81rjAKNNXyKFYwSrpXZhzFVwbk3WxRzEsiqGxHbn7B4eBop6RC1Sgx) |
| take_offer (offer 1) | [**9,951**](https://solscan.io/tx/52ej6M3zFt5kgMGKUef9VGZdmZWqJdSoHCvCEB9P3btg7DSbvHkM24uk95W7HXjSX12XHmEmXATC7GLcQQ1U22kK) | [26,706](https://solscan.io/tx/4KLfVqTM2KmwgqF4xECWmNuZWYufsWcocdT5saamWdZQfRYhY7aTsyEyk5pVTxug6LJnngJhWDU7NMiPnZxu9sH2) | [31,628](https://solscan.io/tx/5f2VxEcPUfZbCVHpbYbUntVwfUN4k6ieetxSjdpJVwfck2tDuv2QTGbFFtNcy34Nn8d6bKSp5efzKDSbg7xj5TbJ) | [32,835](https://solscan.io/tx/3sJVTUvGRRtvYisFyqthvYQUZpeLmNN2UtXJq9TsQHW2TLP8YwtiuFGoPvu51w5YoZyJjKc3dM3zF6JXTFRFjc6H) |
| make_offer (offer 2) | [20,205](https://solscan.io/tx/36mSJoMESxSLoxL5apVkoPzptAgFmUM9z2ZVuKpCadQajxbTF3T6BT93bw2ugHfLX7qSXvcBQ96kd8m22y3DsbTH) | [**19,645**](https://solscan.io/tx/PXPGNGCN3RN15L812K9Ho99Xz5YmUgMDaDy8aXuSg1kFgtdX42Z6foLLJkn8X9XB68xgeQsTBQhoDdUfRPKks2f) | [29,198](https://solscan.io/tx/2n38Urd1FsijNB2kbQy1b2cNHrvU7sXwYe5zH9SeyZUJRhUaD8TXSJGkvjEGYCTy3bdmAvEqqE27Ufgcxg3S3uFe) | [38,648](https://solscan.io/tx/185ZpYg3H1Ku4upHPBoBavrTczwzwxQiz7wjqqYWXd8MmxbimbLz7VvjuQdnqAGaAMy11G8M1QqPzXbrPof8gQb) |
| refund_offer (offer 2) | [**5,478**](https://solscan.io/tx/55Q7pTfsew4F4N9DPB21BEqeHPANhkgQmUGAYVerFP73D7qMTp4eeo5CPMpYQqU7SLS4e49fuKtLkZ9XowbyoKET) | [13,387](https://solscan.io/tx/2cNkvA4xuFJBQzFcFTnLrxRzDU1q5617T8TCF5sBS7JeNzCPUxCPfzS37uv1RUg7xs9Mqyya6KDV9GSZxGiToevT) | [17,731](https://solscan.io/tx/Nj8RGLqEgbj8SEhd9hLcB2JQJY7YwkP1CnMdeJFBdsFhftntFqm1j1wAD1Mc715wrkPv2pFCWu93AF29oHQUDYr) | [20,576](https://solscan.io/tx/5on9Fxe6mADcbWwVn43yQ5wYtdWyx2u3Ry2hSniLJjRqoj2J55Hbgv4AbZoVZ5CDp2VrrghEkKRBvmXxjv1TynmY) |
| escrow program's own part, 4 transactions | **28,118** | 36,956 | 93,273 | 102,926 |
| program | [65ybkcg6…](https://solscan.io/account/65ybkcg6mQa9t5EuHtirRdvf2qAu12qRiK6wYBbGk16P) | [FrQwq3iU…](https://solscan.io/account/FrQwq3iUa8ZkWEne1y27webXTAyLgH4Hj6t986t6VS2G) | [5pnmi1Md…](https://solscan.io/account/5pnmi1MdxzXKmgX7ooRSE212rzZK8rb7nNpRTSMqP8V1) | [EG7M3sLL…](https://solscan.io/account/EG7M3sLLwB7MhmtzwYsaxbhZaFDbshL9hmVK79bQVyVq) |

In make_offer the Associated Token Account program creates the vault: 13,480 to 22,480 CU of the make_offers above
(13,585 to 22,585 with the token transfer after it). That is most of the TypeSOL and Pinocchio make_offers (67–77%)
and about a third to a half of the native Rust and Anchor ones (35–46%), whose own part is larger (15,543 to 29,043
CU). The ATA program searches for the vault address's bump itself at 1,500 CU a try, and every offer has its own
vault, so that part depends on the offer (13,510 CU for both of Anchor's, 13,480 and 22,480 for TypeSOL's); programs
that check the vault's address re-derive it, so take_offer and refund_offer can vary with it too. The escrow
program's own part is steadier: TypeSOL's make_offer spent 6,620 CU of its own on both offers. The Pinocchio version takes the offer PDA's bump from the client instead of
searching for it. Mainnet figures differ from the LiteSVM means above. Every run, including the one before the
upgrade, is in [typesol-lang/benchmarks](https://github.com/typesol-lang/benchmarks) (`results/`).

## How it is tested

- **Execution tests.** Programs that use each language feature are compiled and run in LiteSVM (`test/language/`,
  `test/examples/`, `test/integrations/`, `test/security/`), and every complete example of the language guide must
  compile (`test/language/docs-examples.test.ts`).
- **Diagnostics tests.** Refused constructs are tested with the message they get (`test/language/diagnostics.test.ts`,
  and every row of the guide's "What is refused" table).
- **Golden tests.** The generated C of the counter and the generated clients of two programs are compared with golden
  output (`test/golden/`), and CI rebuilds 14 programs on Linux x86_64 against the recorded C, IDL and binary hashes
  (`test/golden/binaries.json`).
- **Randomized tests** against independent oracles:
  - Arithmetic at every integer width is checked against BigInt.
  - Stateful vault, escrow and ledger runs are checked against a TypeScript model.
  - Differential runs send the same transactions to programs built with TypeHelm and their Anchor twins and compare outcomes, account
    contents and balances.
- **Ports against mainnet binaries.** The nine ports above run beside the deployed originals, transaction by
  transaction, and random walks over eight of them (all but multisig), and over Meteora DBC, compare every step.
- **Localnet smoke test.** A script deploys every example to a local validator and drives it end to end; it is run
  by hand, not in CI.

Details are in [docs/testing.md](docs/testing.md).

## Examples

| | |
| --- | --- |
| [`counter.ts`](examples/counter.ts) | PDA init, authority check |
| [`vault.ts`](examples/vault.ts) | System CPI, direct lamport moves, rent floor, close |
| [`escrow.ts`](examples/escrow.ts) | SPL Token CPIs signed by a PDA, atomic swap, refund |
| [`minter.ts`](examples/minter.ts) | capped issuer over SPL Token and Token-2022, set up by the mint's authority |
| [`ledgerbook.ts`](examples/ledgerbook.ts) | enums, Options, a Vec that grows and shrinks its account |
| [`airdrop.ts`](examples/airdrop.ts) | remaining accounts, batch payouts, `loadAccountMut` |
| [`relay.ts`](examples/relay.ts), [`caller.ts`](examples/caller.ts) | generic `invoke`, PDA-signed transfers, return data |
| [`profiles.ts`](examples/profiles.ts) | nested structs, FixedString, events |
| [`orderbook/`](examples/orderbook) | a three-file, 28 KiB zero-copy limit order book |

### Showcase: ports checked against mainnet

[`showcase/`](showcase) holds Anchor and native programs ported and checked against the binaries deployed on mainnet
(same outcomes, account bytes and events; [`showcase/test`](showcase/test)), and the ports of all 46
[solana-developers/program-examples](showcase/program-examples/README.md).
Case studies: [Marginfi v2](docs/case-study-marginfi.md), [Phoenix v1](docs/case-study-phoenix.md), [SPL Stake Pool](docs/case-study-spl-stake-pool.md), [Raydium AMM v4](docs/case-study-raydium-amm.md), [Raydium CLMM](docs/case-study-raydium-clmm.md),
[Raydium CP-Swap](docs/case-study-raydium-cp-swap.md), [Jito MEV](docs/case-study-jito-mev.md),
[coral-xyz/multisig](docs/case-study-multisig.md), [an Anchor escrow](docs/case-study-escrow.md).

| | |
| --- | --- |
| [`raydium-cp-swap/`](showcase/mainnet/raydium-cp-swap) | Raydium CP-Swap in full, all 21 instructions: constant-product swaps, LP deposits and withdrawals, Token-2022 transfer fees, a price oracle, creator fees and their shares, permissioned pools, supported mints |
| [`raydium-clmm/`](showcase/mainnet/raydium-clmm) | Raydium CLMM in full: concentrated-liquidity positions as NFTs, swaps and multi-hop routes across tick arrays, limit orders, rewards, dynamic fees, u256 math |
| [`jito-mev/`](showcase/mainnet/jito-mev) | Jito's tip payment, tip distribution and priority fee distribution: tips paid out per leader, Merkle-proof claims, epochs and expiry |
| [`marginfi/`](showcase/mainnet/marginfi) | Marginfi v2 in full, all 124 instructions: I80F48 fixed-point arithmetic, zero-copy accounts, oracles (Pyth, Switchboard, staked SOL, Scope, venue exchange rates), the risk engine, liquidation and bankruptcy, flash loans, orders, rebalances, and the Solend, Kamino, Drift and JupLend banks |
| [`phoenix/`](showcase/mainnet/phoenix) | Phoenix v1, Ellipsis Labs' on-chain limit order book and a native program, in full, all 28 instructions: price-time matching over lib-sokoban red-black trees in one market account, every order type, self-trade behaviours, time in force, eviction, cancels, seats and fees, its events as Log self-CPIs byte for byte |
| [`spl-stake-pool/`](showcase/mainnet/spl-stake-pool) | SPL Stake Pool in full, all 27 instructions, a native program and the one behind most liquid staking tokens: pools of stake across up to 20,000 validators, SOL and stake deposits and withdrawals, rebalancing over epochs, fees and authorities, token metadata |
| [`raydium-amm/`](showcase/mainnet/raydium-amm) | Raydium AMM v4, the original constant-product AMM and a native (non-Anchor) program, in full: pool creation, deposits and withdrawals, the v1 and v2 swaps, P&L and administration, down to its log records and panics |
| [`meteora-dbc/`](showcase/mainnet/meteora-dbc) | Meteora Dynamic Bonding Curve 0.2.2 in full, all 35 instructions: configs, pool creation on SPL Token and Token-2022 (transfer fees and hooks), the three swap modes, fee schedulers and the rate limiter, fee claims, the locker, and the migrations into DAMM v1 and DAMM v2. Under Meteora's Non-commercial Licence (its own `LICENSE.md`); log text and compute units are not compared |
| [`percolator/`](showcase/mainnet/percolator) | Percolator v12.20, Anatoly Yakovenko's perpetuals risk engine and its native program, in full, all 27 instructions, against the immutable mainnet build: one 1.5 MB slab of 4,096 accounts, U256 and U512 arithmetic, trades through matcher programs, funding, liquidation, the keeper crank with pro-rata loss socialisation and side resets, resolution and teardown. The author's own suite gives the same outcome on every test under both binaries (660 passed). Upstream is educational and not audited |
| [`percolator-v16/`](showcase/mainnet/percolator-v16) | Percolator v16 at commit 7b110913 (engine 5e3af07), Anatoly Yakovenko's multi-asset perpetuals risk engine and its native program, all 50 instructions: portfolios of up to 14 legs, trades direct, batched and through matcher programs, the crank with liquidation, bankrupt closes, Recovery and resolution, insurance and backing buckets with source liens, terminal close-out. Compared with a binary built from the author's pinned source (not a deployed program). Upstream is educational and not audited |
| [`multisig.ts`](showcase/mainnet/multisig/multisig.ts) | coral-xyz/multisig: stored instructions run with `invokeInstruction`, a PDA signing, Anchor's Borsh accounts |

## Ported and checked against mainnet binaries

Each port is the whole program, written in TypeSOL from the original's source. Its tests send every transaction to
the port and to the binary deployed on mainnet, both in LiteSVM, and require the same outcome, events, return data and
bytes in every account the transaction names, and the same error code and log lines, with the exceptions each case
study lists. Of those, the kinds that recur:

- **Error-message text.** The Anchor ports log their errors in TypeSOL's words, with Anchor's codes; Jito's, Raydium
  CLMM's and the multisig's also leave out Anchor's `Instruction: …` lines.
- **Panics.** Where the original panics, Marginfi, Raydium CLMM, Raydium CP-Swap and Jito MEV fail with a numbered
  error, and Marginfi also answers a few runtime errors that carry no code (`AccountBorrowFailed`, `BorshIoError`)
  with numbered ones; the tests require that both fail.
- **Informational logs.** Marginfi writes only the original's `WARN` lines, of about 160 `msg!` lines.
- **Raydium CLMM's reward mints**, kept in the order added, so `OperationState`'s bytes differ when two or more are
  listed.
- **Compute.** A Percolator keeper crank that exceeds the compute budget in the original completes in the port.

Phoenix v1, Raydium AMM v4, SPL Stake Pool and Percolator match every log line of the compared transactions, panics
included, except the runtime's compute-unit lines. The port must also use fewer compute units on every transaction that succeeds. A case study for
each (for Percolator, the port's README) says what was compared and what was not.

| Program | Kind | Instructions | Transactions compared |
| --- | --- | ---: | ---: |
| [Marginfi v2](docs/case-study-marginfi.md) | Anchor, lending | 124 | 2,321 |
| [Phoenix v1](docs/case-study-phoenix.md) | native, limit order book | 28 | 3,575 |
| [SPL Stake Pool](docs/case-study-spl-stake-pool.md) | native, liquid staking | 27 | 2,107 |
| [Raydium CLMM](docs/case-study-raydium-clmm.md) | Anchor, concentrated liquidity | 37 | 308 |
| [Raydium CP-Swap](docs/case-study-raydium-cp-swap.md) | Anchor, constant product | 21 | 136 |
| [Raydium AMM v4](docs/case-study-raydium-amm.md) | native, constant product | all | 144 (60 random steps) |
| [Jito MEV](docs/case-study-jito-mev.md) | Anchor, three programs | 24 | 150 |
| [Percolator v12.20](showcase/mainnet/percolator) | native, perpetuals risk engine | 27 | 139,185 (132,031 random or mutated: 3,711 in random walks on fixed seeds, 128,320 from the mutation fuzzers) |
| [Percolator v16 at commit 7b110913 (engine 5e3af07)](showcase/mainnet/percolator-v16) | native, multi-asset perpetuals risk engine; compared with a binary built here from the author's pinned source, not a deployed program | 50 | 70,975 |
| [coral-xyz/multisig](docs/case-study-multisig.md) | Anchor | all | 55 |

No Percolator v16 build is deployed, so its row is the one port above not compared with a mainnet binary: its
reference is the Rust build of the pinned commits (reproducible, its recipe matching the author's recorded hash at an
older commit). Not compared there: a deployed program, matchers other than the three the author's tests load and one
of the tests' own, and a few paths no instruction sequence reached (its README lists them); where the reference runs
out of compute units the port is compared with the reference run under a raised budget. The author's own suite ran on
both binaries, with every transaction compared (2,324,990 of 2,324,991 identical, the other a force-close that exceeds
the reference's compute budget); none of the 2,127,486 identical successes costs the port more (port 67,489,438,873
units, reference 128,297,605,017). A first run, on an earlier binary of the port, had found
282 such successes at the author's largest market shapes (ResolveMarket, CloseSlab, InitMarket); the cause was fixed
and the full run repeated (its README has the figures).

A further port is held to a narrower comparison and is not counted above:
[Meteora Dynamic Bonding Curve 0.2.2](showcase/mainnet/meteora-dbc) (Anchor, launchpad, all 35 instructions, with its
migrations into DAMM v1 and DAMM v2). Outcomes, error codes, account bytes, inner instructions (its events are
self-CPIs) and return data are compared as for the ports above, with the exceptions its README lists; of the log only
the events' `Program data:` lines are compared, not the rest of its text, and compute units are not compared. The
port, its tests (`showcase/test/meteora-dbc*.ts`) and their fixtures (`showcase/test/fixtures/meteora-dbc/`) are under
Meteora's Non-commercial Licence, not this repository's (see [NOTICE](NOTICE)).

Each count is what a default test run compares, with the fetch-only binaries present (`pnpm fetch:programs`); the
Percolator v16 count needs its reference binaries built as well (`scripts/percolator-v16-reference/build.sh` and
`probe.sh`, Docker), as CI's `percolator-v16` job does, and is the sum of the `percolator-v16 compared: …` line each of
its test files prints (without the binaries those files skip and print 0). Random
walks, with fixed or printed seeds, run on top of the other ports' counts ([docs/testing.md](docs/testing.md)); the
multisig port has none. The
sources are in [`showcase/mainnet`](showcase/mainnet), and where each original binary comes from is recorded in
[test/programs/SOURCES.md](test/programs/SOURCES.md).
