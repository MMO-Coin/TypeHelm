# TypeHelm CLI reference

Run `node dist/bin.js --help` from a [built checkout](../README.md#try-the-compiler), or use
`npx --no-install typehelm --help` in a project after `npm install`.

`typehelm <command> --help` prints the same text for one command. Options are checked: an unknown option is an
error. Exit codes: **0** success, **1** failure (compile errors, failed deploy, …), **2** usage error,
**3** `verify` mismatch.

| Command | What it does |
| --- | --- |
| `typehelm audit [<program.ts> \| <program>…] [--strict] [--json]` | [Review account declarations](#local-program-checks) and show source locations and suggested checks. |
| `typehelm fuzz [<program.ts> \| <program>] [--runs <count>] [--seed <number>] [--starter <template> \| --property] [--json]` | [Generate test inputs](#local-program-checks) for the IDL and optionally run properties in LiteSVM. |
| `typehelm dev [<program>] [--port <number>] [--test] [--app] [--auto]` | Start [Dev Studio](#dev-studio) to rebuild on save, run instructions in LiteSVM and compare compute use. |
| `typehelm create [<dir>] [--template <starter>] [--name <program>] [--yes] [--install\|--no-install] [--agent-files\|--no-agent-files]` | [Choose a starter](#typehelm-create), install its dependencies and check the program. |
| `typehelm init [<dir>] [--name <program>] [--template <starter>] [--no-agent-files]` | Create a project ([below](#typehelm-init)). |
| `typehelm new <program> [--template counter\|vault\|escrow]` | In a project: add a program, `programs/<program>.ts` and `tests/<program>.test.ts` from the template, and its entry in `typehelm.json`. Refuses to overwrite files or reuse a name, and to write through a symbolic link inside the project (a linked `programs/` or `tests/`, or a link where a new file goes). |
| `typehelm doctor [--fix] [--sbpf …] [--url <rpc>] [--config <cli config>]` | Check what building, testing and deploying need: Node.js, the platform-tools (and a `toolchain` row: the tested ones, or untested with both versions), the Solana CLI, Docker (optional for container builds and automatic fallback), its keypair, the RPC (`--url`, a cluster moniker, or the CLI config) and the keypair's balance there, and the project. Each problem is printed with the command that fixes it. The last line says what is ready (building and testing, or also deploying) and what the warnings concern. Exit code 1 when building is impossible (Node.js or the platform-tools missing); deploy pieces are warnings. |
| `typehelm build [<program>…] [--sbpf v0\|v1\|v2\|v3] [--profile] [--stack-auto on\|off] [--toolchain-strict] [--debug] [--auto\|--no-setup] [--docker [--typesol-version <v>] [--release-record <file>]] [--quiet]` | In a project: build every program (or those named) into `<out>/<name>/`: `<name>.so`, `<name>.json` (Anchor IDL), `<name>.client.ts` (TypeScript client, see [client.md](client.md)), `<name>.c`, `<name>.build.json` (the compiler, TypeScript, clang and platform-tools versions, the host, the SBPF version, each source's sha256 and the binary's). Each source's sha256 is that of the bytes the compiler read, and the build fails without a manifest when a source or the runtime changes while it runs (an editor saving a file mid-build), so a manifest never pairs a binary with sources that did not make it. A program that does not fit the stack is laid out another way when it can ([Memory](language-basics.md#memory-stack-and-heap)): each step is printed as a `note:` and recorded in `<name>.build.json` under `stack` (`actions`, in order: `scope`, `noinline` or `heap`, with what each was for, and `frames`, the frames of the functions that did not fit before and after); a program that fits has no `stack` field. `--stack-auto off` makes such a build fail instead, as `const STACK_AUTO = false` in the program does (with `--docker`, write the constant). With platform-tools other than the tested ones it warns once; `--toolchain-strict` (or `TYPEHELM_TOOLCHAIN=strict`) refuses them. The first build creates `<out>/deploy/<name>-keypair.json` and records the address in `typehelm.json`; later builds refuse a different keypair. First builds may run at once (several programs, or several processes): the keypair is created exclusively (a process that loses the race uses the winner's key) and `typehelm.json` is updated one process at a time and replaced whole, so each address is kept. Without the keypair (a fresh clone, CI) it builds at the recorded address and says so; only `deploy` needs the keypair. `--docker` builds in the pinned container instead ([below](#build---docker-and-verify---docker)). |
| `typehelm build <file.ts> [--out <dir>] [--program-id <keypair.json>] [--sbpf …] [--profile] [--stack-auto on\|off] [--toolchain-strict] [--debug] [--auto\|--no-setup] [--docker …] [--quiet]` | Outside a project (or a file that is not one of its programs): build that file. Its keypair is `--program-id`, which must exist, or `<out>/<name>-keypair.json`, created on the first build. A project program's `.ts` builds as that program. |
| `typehelm check [<program>… \| <file.ts>] [--json] [--debug] [--stdin \| --files]` | Type-check and validate without building. In a project, no argument checks every program (or those named) and exits 1 if any has errors. `--json` prints `{ ok, diagnostics: [{ file, line, column, message }] }`, always (a missing file or unreadable `--files` input is a diagnostic too, exit 1 or 2); `--stdin` checks the text given on stdin as that file (its imports come from disk); `--files` reads `{ "files": { "<absolute path>": "<text>", … } }` from stdin and checks with those texts instead of the disk (an editor's unsaved buffers). |
| `typehelm clone [<address>…] [--url <rpc>] [--config <cli config>] [--out <dir>]` | Copy cluster accounts and programs for the tests (Anchor's `[test.validator.clone]`): each account to `<address>.json` (lamports, owner, data), each program to `<address>.so` (its ELF, from the ProgramData account for upgradeable programs), in `tests/accounts` (`"accounts"` in `typehelm.json`) or `--out`. Without addresses it clones the project's `"clone"` list. `testProgram` loads that directory into its LiteSVM; commit it so the tests run offline. |
| `typehelm emit-c <file.ts> [--out <file.c>] [--profile]` | Print or write the generated C. |
| `typehelm mcp` | Serve check, IDL, docs and rules over stdio. Add `--project` for generation, builds and log debugging. Add `--allow-tests` in trusted projects for Vitest. Print [client settings](ai.md) with `--config codex`, `--config claude` or `--config cursor`. |
| `typehelm deploy [<program>…] [--url <rpc>] [--keypair <payer.json>] [--config <cli config>] [--dry-run] [--sbpf …] [--toolchain-strict]` | Build (`--toolchain-strict` as for `build`), then `solana program deploy --use-rpc` at the program keypair's address. Deploying again upgrades (the payer must be the upgrade authority). `--dry-run` builds and prints the commands. It needs a cluster, `--url` or `json_rpc_url` in the Solana CLI config: it never falls back to the CLI's default. Before sending anything it checks that the payer keypair exists (if not, it stops with `solana-keygen new`), prints the cluster's host and the payer, checks that the RPC answers and that the payer holds enough for the rent (about twice the binary's on a first deploy, while the buffer exists), and says what to do if not (start `solana-test-validator`, `solana airdrop` on devnet or a local validator). Needs `solana` on PATH. |
| `typehelm idl publish [<program>…] [--url <rpc>] [--keypair <authority.json>] [--config <cli config>] [--non-canonical]` | Compile (the binary is not rebuilt), then write each IDL to the Program Metadata program (seed `idl`). Canonical IDLs must be signed by the upgrade authority. Defaults come from the Solana CLI config (`~/.config/solana/cli/config.yml`); it prints the cluster's host and the payer before sending. |
| `typehelm cpi <idl.json> [--out <file.ts>] [--prefix <name>] [--address <base58>]` | Generate TypeHelm helpers that call another program from its IDL. Unsupported instructions are listed on stderr. |
| `typehelm port <idl.json> [--out <file.ts>]` | A TypeHelm program skeleton from an Anchor IDL (0.30+/1.x), to port an Anchor program: account structs, enums, errors, events and one function per instruction with its accounts and arguments, each body `require(false, …NotPorted)` until written. Instruction discriminators (an explicit `@discriminator` when the name derives another), account names and error codes are kept, so existing clients keep working where the layouts match; notes on stderr list where they do not (Borsh `String`/`Option` in account data, a `Vec` that is not the last field). Error codes that skip ahead are kept with `@code`, and zero-copy types keep their IDL `repr`, `serialization` and field names (`@repr`, `@serialization`, `@idlName`). |
| `typehelm client <idl.json> [--out <file.ts>] [--address <base58>]`, `typehelm client --address <program id> [--url <rpc>] [--config <cli config>] [--out <file.ts>]` | Generate a typed TypeScript client on `@solana/kit` from an Anchor IDL (0.30+/1.x or TypeHelm); the IDL is validated first, and what the client leaves out is printed as notes. Without a file, the IDL is read from the chain: the canonical Program Metadata IDL, else Anchor's IDL account. See [client.md](client.md). |
| `typehelm verify <program\|file.ts> [<deployed.so>] [--address <program id>] [--url <rpc>] [--config <cli config>] [--sbpf …] [--manifest <name.build.json>] [--docker …]` | Rebuild and compare with what is deployed ([below](#typehelm-verify)). |
| `typehelm debug <logs.txt\|-> [--idl <program.json>] [--program <id>] [--json]` | [Inspect failed calls](#debugging-saved-logs) in local Solana logs. |
| `typehelm profile <logs.txt\|-> [--program <id>]` | Compute units per TypeScript line from the logs of a `--profile` build's transaction (exit 1 when the logs have no markers). |
| `typehelm help <command>` | Same as `typehelm <command> --help`. |
| `typehelm --version` | Print the version. |

`clone`, `client --address`, `verify` and `idl publish` give up on an RPC request after 30 seconds
(`TYPEHELM_RPC_TIMEOUT=<seconds>` changes it) and, like `doctor` and `deploy`, name only the RPC's host and the cause
when one fails (an RPC URL can carry an API key). A `--config` file that does not exist is a usage error everywhere.

For v0 through v2, `build`, `deploy`, `verify` and `typehelm/testing` compare the active clang with the one the release is tested
with (`TESTED_TOOLCHAIN` in `typehelm/compiler`: Agave 3.1.10, platform-tools v1.52): another one gets one warning per
process on stderr. `TYPEHELM_TOOLCHAIN=strict` makes it an error everywhere, `warn` is the default.

## Local program checks

In a new starter, run these commands after installing dependencies.

```sh
npm run audit
npm run fuzz -- --seed 42 --runs 32
```

For an existing project, use `npx --no-install typehelm audit` to review every program or pass a program name.
You can also point either command at one source file, for example `typehelm audit programs/vault.ts`.
The compiler resolves account groups and type aliases before the review. Each item includes a location and a suggested check.

| Rule | What to review |
| --- | --- |
| THS001 | Writable accounts without a required signer. Decide whether anyone should be able to request the write. |
| THS002 | Writable `AccountInfo` with no declared owner or fixed address. Check how the program verifies the account. |
| THS003 | Caller-selected program address. Check which programs may receive a CPI. |
| THS004 | Writable account marked `Dup`. Check what happens when two roles share an account. |
| THS005 | Fallback handler. Review how it treats unmatched instruction data. |
| THS006 | Raw SBPF v3 ABI. Check the fixed layout and client encoding. |

These are review prompts. The analyzer checks declarations and does not follow control flow, prove authorization or verify program logic.
Manual checks in a function body can explain a warning. By default, review items let the command succeed.
Use `--strict` to exit with code 1 on any item. Use `--json` for the signer and writable account lists, review count and diagnostics.

### Reproduce a fuzz run

`typehelm fuzz vault --seed 42 --runs 32` generates typed inputs for each IDL instruction and checks that encoding,
decoding and re-encoding preserve the values and bytes. This mode needs no SDK or LiteSVM and does not execute the program.
An instruction without arguments runs once. Fallback handlers have no IDL entry. Unsupported types and oversized cases
fail the run. A case can contain up to 4,096 values and 24 levels of nesting.

Use a seed from 0 to 4294967295 (default 1) and 1 to 256 runs (default 16). Repeat the command with the same source,
version, seed and run count to replay generated inputs. `--json` includes a SHA-256 fingerprint of the encoded cases.
The seed controls test inputs. Wallet keys are fresh and project code may have its own randomness.

### Check state in LiteSVM

The generated `npm run fuzz` script adds `--starter` with the template name. It builds the program once and runs
each case on a fresh local ledger. The eleven starters cover counter increments, vault balances, escrow settlement,
token sales, staking locks, NFT purchases, swaps, vesting, voting, invoices and XP redemption.
These checks exercise specific scenarios. They do not cover every instruction path or replace a security review.

For your own program, add `tests/<program>.property.ts` and use `--property` instead of `--starter`.
For example, save this as `tests/counter.property.ts` for a program named `counter`.

```ts
import { strictEqual } from "node:assert";
import type { FuzzProperty } from "typehelm/testing";

export const property: FuzzProperty = async (t, { integer }) => {
  const authority = await t.wallet();
  const counter = await t.pda("counter", authority);
  const accounts = { authority, counter };
  const by = integer(0n, 1_000_000n);
  t.ok(await t.send(authority, t.ix("initialize", {}, accounts)));
  t.ok(await t.send(authority, t.ix("increment", { by }, accounts)));
  strictEqual((await t.account("Counter", counter))?.count, by);
};
```

```sh
node --experimental-strip-types ./node_modules/typehelm/dist/bin.js fuzz counter --property --seed 42 --runs 32
```

Only use these two simulation flags in trusted projects. They can import local TypeScript from `app/scenario.ts`
or the property file with the permissions of your Node process. Keep stdout clear for JSON output.
Throw on a failed assertion. The runner stops at the first failure and reports the case, seed and generated draws.
It resets the ledger between cases. Keep module-level state out of your property.

## Dev Studio

From a project with LiteSVM installed, run `npx --no-install typehelm dev`. Give the program name if the workspace has several programs.
Open http://127.0.0.1:4174 or choose a different port with `--port`. Use Linux, macOS or WSL2. Add `--auto` to allow the same SDK setup
and Docker fallback as `typehelm build --auto`. The first build can create a program keypair under the output directory.

Try the counter starter. Run **initialize** with the default signer and leave the PDA blank. Choose **increment**, enter 5 and run it twice.
Open the counter in **Account changes** to see the decoded values. Switch to **Guest** and run it again to see the rejection and logs.
Use whole numbers for integer fields, base58 for public keys and JSON for composite values. Quote large integers inside JSON.
The simulator fills in fixed accounts, derives PDAs where the IDL supplies enough information and remembers accounts by name.
Check the addresses before reusing them. Custom token accounts or external programs may need fixtures in `tests/accounts`.

Studio watches the program and its recorded TypeScript imports. A save rebuilds the binary, IDL and client. An unchanged program address,
instruction interface and account layouts let you keep the ledger. If a build fails, fix the error and save again. If the interface changes,
reset the ledger to load it. Restart Studio after changing project settings, app scenarios or the interface used by an app client.
Reset also clears local history. Browser tabs share one ledger. Ctrl+C stops the server.

The profiler keeps the last 20 receipts. Each includes LiteSVM compute units, logs and accounts before and after the call.
Compute deltas compare the previous matching action, inputs, accounts and success status. Ledger state can still differ between runs.
Binary size is the compiled file size in bytes. Build time includes the CLI process. Use `typehelm profile` for statement-level measurements.

Only use the following options in a trusted project. They execute project code with your permissions.

- `--test` runs the installed Vitest runner against `tests/<program>.test.ts` after each successful build.
- `--app` loads `app/scenario.ts` for prepared accounts and actions. Use `npm run studio` in new starters to set the right Node flags.
  In the escrow starter, create an offer and then accept or refund it. In a full-stack app, `npm run dev` still opens the original app.
  For an older app on Node 22.12, use `node --experimental-strip-types ./node_modules/typehelm/dist/bin.js dev --app`.

Studio binds to loopback and uses disposable signers. Simulation does not submit transactions to a cluster.
Keep the port private. Project tests and scenarios can make their own network calls.

## Compiler diagnostics

The debugging commands below require TypeHelm 0.57.0 or later.
Use `node dist/bin.js` in place of `typehelm` when running from the repository root.

Run `typehelm check counter.ts --debug` for a diagnostic code and the lines around each error.
For example, if `count` is a `u64`, the compiler can point to the exact `42` in
`counter.count += 42` and suggest `42n`. Review the preview and edit the source yourself.
For `typehelm build --debug`, stderr also shows the compiler version, SBPF target, backend and profiling setting.

Use `typehelm check --json --debug` for editor integrations. Each diagnostic includes a `debug` object
with `code`, `summary`, an optional `suggestion` and, when the replacement is clear, an `edit`.
An edit contains `line`, `column`, `length` and `replacement`. Lines and columns start at 1.
Columns and lengths count UTF-16 code units. Apply a preview only to the same revision of the file,
then run the check again. With `--stdin` or `--files`, the supplied buffers take priority over disk.
Plain `check --json` keeps the existing diagnostic fields.

| Code | What to check |
| --- | --- |
| TH1001 | Spelling of an identifier |
| TH1002, TH1003 | Missing names and imports used as values |
| TH1004 | Mixed number and bigint operands |
| TH1005 | Write access |
| TH1006 | Module paths |
| TH1007 | Function return types |
| TH1008 | JavaScript globals unavailable on chain |
| TH1000 | Other compiler errors. Read the original message and hint. |

## Debugging saved logs

Save the runtime log messages with one entry per line. Use the IDL from the build that produced the logs.

```sh
typehelm debug logs.txt --idl target/counter/counter.json
typehelm debug - --json < logs.txt
```

Each failed invocation gets its own entry with the program ID, log line and any available call depth,
compute usage and last profile marker. A marker identifies the last statement observed in a profiled build.
It cannot prove where execution stopped. For a breakdown by statement, use `typehelm profile`.

The debugger decodes error names only when the failing program matches the IDL address.
An explicit IDL error takes priority over built-in TypeHelm and TypeSOL codes.
Use `--program <id>` to filter calls. A caller can handle a failed inner call, so this report alone
cannot tell you whether the transaction succeeded. The command reads local files or stdin and never contacts an RPC.

Exit code 0 means the debugger recognized at least one matching invocation or failure.
Exit code 1 means there were no matching logs or the input could not be read or decoded. Usage errors return 2.

## Automatic compiler setup

With TypeHelm 0.57.0, you can build a starter directly from its project folder.

```sh
npx --no-install typehelm build --auto
```

In a terminal, `typehelm build` tries the normal build first. If it needs a missing SDK, it installs
one and retries. Programs that compile directly to SBPF can skip the download. To prepare a machine
in advance, run `typehelm doctor --fix`. It uses the project target or defaults to v0. Use
`typehelm doctor --fix --sbpf v3` for v3. The command runs the usual diagnostics after setup.
It leaves your Solana CLI, wallet and RPC settings alone. Plain `doctor` only reports problems.

- **Scripts and CI**. With redirected input or stderr, pass `--auto` or set `TYPEHELM_SETUP=auto` to opt in.
  Use `--no-setup` or `TYPEHELM_SETUP=off` to disable automatic downloads and fallback.
  The compiler API can reuse a cached SDK and never starts an installation.
- **Local tools**. Existing Agave installations take priority over the cache. TypeHelm respects
  `TYPEHELM_SBF_SDK` and, for v3, `TYPEHELM_V3_LLVM`, including their legacy `TYPESOL_` names.
  If you set one of these paths, correct it or unset it before asking TypeHelm to install the SDK.
- **Downloads**. TypeHelm checks the SHA-256 of each official Anza release archive before extraction.
  It needs `tar` with bzip2 support. Allow about 800 MB of downloads per SDK on Linux or macOS
  (x64 or arm64) and up to 1.4 GB on Windows x64, plus room for extraction. Windows uses native
  executables with matching SBPF headers and libraries from the Linux archive. Use WSL2 for LiteSVM.
  The cache under `~/.cache/typehelm/sdk` keeps Agave 3.1.10 headers with platform-tools v1.52
  for v0 through v2 and a separate v1.56 LLVM for v3.
- **Offline setup**. Set `TYPEHELM_SDK_ARCHIVES` to a directory containing the original archives
  under their release tags. For example, Linux x64 v0 needs
  `v3.1.10/solana-release-x86_64-unknown-linux-gnu.tar.bz2` and
  `v1.52/platform-tools-linux-x86_64.tar.bz2`. This setting disables SDK downloads and automatic Docker fallback.
- **Docker**. If setup is unavailable, for example because `tar` is missing, an automatic build can use
  the [local Docker compiler](#build---docker-and-verify---docker). The first image build may need network access.
  A checksum failure, a compiler error or `--stack-auto off` prevents automatic fallback.
  Use `--docker` by itself to choose Docker explicitly.

## SBPF v3

TypeHelm 0.54.0 fixes how SBPF v3 calls the wide multiply and shift helpers in native
and Docker builds. If you used 0.53.0 for a v3 program with wide arithmetic, including
`mulDiv` or `mulDivCeil`, rebuild it and rerun your execution tests.
Programs built with an earlier compiler may have a different binary hash.

The default target stays at v0. Opt in with `--sbpf v3`. The direct backend is experimental.
Check `directV3.status` in the build manifest and review the [account and runtime assumptions](security-model.md#sbpf-v3-builds)
before enabling a [direct profile](https://github.com/MMO-Coin/TypeHelm/blob/main/benchmarks/phase12/scale-v3/README.md#options-and-compatibility).
For the source examples below, build the checkout with `pnpm install --frozen-lockfile` and `pnpm build`.

### With Docker

With Docker running, try the counter from the repository root. The container supplies the Agave SDK
and LLVM. The first command creates a local program keypair in the output directory. Keep it private.

```sh
node dist/bin.js build examples/counter.ts --out out/v3 --sbpf v3 --docker
node dist/bin.js verify examples/counter.ts out/v3/counter.so --docker
```

For a project, use `"sbpf": "v3"` in `typehelm.json` or `typesol.json`, then run `typehelm build --docker`.
The flag takes precedence over the config. Both import names use TypeHelm. Historical TypeSOL images
selected by `--typesol-version` or `--release-record` cannot build v3.

### With a local SDK

Keep the existing Agave 3.1.10 C SDK and platform-tools v1.52 for older targets.

On Linux x64 or WSL2, install [Anza platform-tools v1.56](https://github.com/anza-xyz/platform-tools/releases/tag/v1.56)
in a separate directory. The compiler checks both the clang and linker revisions before building v3.
Run these commands in Bash from the repository root.

```sh
tools=$(mktemp -d)
curl -fL https://github.com/anza-xyz/platform-tools/releases/download/v1.56/platform-tools-linux-x86_64.tar.bz2 -o "$tools/platform.tar.bz2"
echo "afdad6e0672942b00d69fc51ebde0d182c9b9ed21e078357fcedb50f921dae2d  $tools/platform.tar.bz2" | sha256sum -c -
tar -xjf "$tools/platform.tar.bz2" -C "$tools" --wildcards '*llvm/*'
export TYPEHELM_V3_LLVM="$tools/llvm"
node dist/bin.js doctor --sbpf v3
(cd demo && node ../dist/bin.js build --sbpf v3 --toolchain-strict)
(cd demo && node ../dist/bin.js verify reward target/reward/reward.so)
```

Keep the extracted LLVM directory and set `TYPEHELM_V3_LLVM` again in new shells.
If the SDK already includes v1.56 LLVM, the compiler can find it there.
An explicit `--sbpf v3` overrides the project setting. Set `"sbpf": "v3"` in `typehelm.json`
or `typesol.json` to use it for workspace builds and tests. The compiler API accepts
`build(entry, outDir, address, { sbpf: "v3" })`. Verification reads the target from the ELF by default.

V3 uses static syscalls, a separate linker script and a fixed 4 KiB frame per function.
The manifest records both v3 runtime files. A missing toolchain stops the build.
Use a v3-capable Solana CLI for deployment. We used Agave 4.5.0 for the
[XP demo](https://github.com/MMO-Coin/TypeHelm/tree/main/demo). Check your cluster's
[deployment rules](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0500-disable-deployment-of-sbpf-v0-v1-v2.md)
before picking a target.

## typehelm create

Run `npm create typehelm@latest` or `typehelm create` in a terminal to choose a folder, starter and program name. The wizard asks whether to include
AI editor rules and MCP configuration, then whether to install dependencies. You can cancel before writing any files.
Choose a program starter or one of the [eight full-stack applications](applications.md). Choose a new or empty directory. For a folder that already contains files, use [typehelm init](#typehelm-init).

Pass `--yes` or `-y` for scripts and terminals without interactive input. Without further options this creates
a counter in `my-app`, derives the program name from the directory and leaves out AI editor files.

```sh
npm create typehelm@latest my-app -- --yes --template vault --name treasury
cd my-app
npx --no-install typehelm doctor --fix
npm test
```

The wizard runs npm with dependency lifecycle scripts disabled, then runs the local compiler's `check` command.
This first check needs no Solana SDK or wallet. For LiteSVM tests, prepare the compiler with `typehelm doctor --fix`.
Use `--no-install` to skip both installation and checking. To opt in to the editor rules, pass `--agent-files`.
If installation fails, keep the generated files and retry from the project directory.

## typehelm init

`typehelm init [<dir>] [--name <program>] [--template <starter>] [--no-agent-files]` creates a project:

- `typehelm.json`, `programs/<name>.ts`, `tests/<name>.test.ts` (LiteSVM), `package.json`, `tsconfig.json`,
  `programs/tsconfig.json` (with the editor plugin), `.vscode/settings.json` (the workspace TypeScript, so the plugin
  loads) and `.gitignore`;
- the rules for AI coding agents (`AGENTS.md`, `CLAUDE.md` importing it, `.cursor/rules/typehelm.mdc`) and the MCP
  server configuration (`.mcp.json`, `.cursor/mcp.json`, `.codex/config.toml`, see [ai.md](ai.md)). `--no-agent-files` leaves them out
  (`AGENTS.md`, `CLAUDE.md`, `.cursor/`, `.mcp.json`, `.codex/config.toml`). Otherwise `init` lists them after the files it created.

`<name>` must be snake_case; by default it is derived from `<dir>` (`my-app` → `my_app`). [Application starters](applications.md) also include a local web app and README. The program-only template picks the
program and its test: `counter` (default, a PDA counter per user), `vault` (SOL at a PDA: deposit, withdraw above
rent, close) or `escrow` (SPL tokens: make, take, refund, the offer PDA signing for its vault). `init` refuses to
overwrite files, and to write through a symbolic link inside `<dir>` (a linked `.cursor/`, say, whose files would
land wherever it points; `<dir>` itself may be a link). It warns, with the install commands, when the platform-tools that building needs are missing, and
says whether the Agave CLI is missing or only its platform-tools (on Linux arm64, where there is no Agave CLI, the
commands that set up the platform-tools' `linux-aarch64` package).

The npm CLI creates a starter with a `typehelm` alias pinned to the installed version of `@typehelm/cli`.
When you run `init` from a checkout, the starter links to that checkout. Rebuild the compiler with `pnpm build`
to pick up changes. If you installed a private CLI tarball, the starter includes an `.npmrc` with `install-links=true`.
This tells npm to install a copy of the compiler so that `typehelm/testing` can load the project's LiteSVM dependency.
Both setups use a local `file:` path. Keep the original compiler directory available for reinstalls.

## typehelm verify

`typehelm verify <program|file.ts> [<deployed.so>] [--address <program id>] [--url <rpc>] [--config <cli config>]
[--sbpf …] [--manifest <name.build.json>] [--docker …]` rebuilds the program and compares it with what is deployed.

- **Without a `.so`** it reads the program from the cluster (`--url`, cluster monikers such as `mainnet-beta` included,
  else the Solana CLI config) at `--address` or the address `typehelm.json` records, under any loader (v2, upgradeable
  v3, v4). It prints the upgrade authority (or that the program is immutable) and the last deploy slot, and compares
  the IDL published with `typehelm idl publish` (a published IDL that differs is a mismatch).
- **With a `.so`** (e.g. from `solana program dump`) it compares with that file.
- Trailing zero padding is ignored; the SBPF version is read from the deployed ELF unless `--sbpf` is given.
- **On a mismatch** it prints the rebuild's toolchain (clang, platform-tools, host, compiler) and the deployed build's
  when a build manifest's binary hash is the deployed bytes' (`--manifest`, `<deployed>.build.json` next to a given
  `.so`, or the local build's), and what differs; otherwise it says the deployed side's toolchain is unknown (a
  program on chain records none). A host difference alone is named as such; it counts only between builds of 0.44.1
  or earlier, whose programs with 128-bit or signed division linked platform-tools' compiler-builtins (laid out
  differently by each host package).
- `--docker` rebuilds in the pinned container and, on a match, prints what was verified
  ([below](#build---docker-and-verify---docker)).

## build --docker and verify --docker

Both commands run the **native TypeHelm compiler** from the CLI package you are using. It reads
`"typehelm"` and `"typesol"` imports directly. You can migrate a multi-file program one file at a time.
If you work from a checkout, run `pnpm build` after changing the compiler.

```sh
typehelm build counter.ts --docker
typehelm verify counter.ts target/counter.so --docker --manifest target/counter.build.json
```

The CLI builds a local `typehelm-build` image from `docker/Dockerfile`. The image contains the compiled
TypeHelm modules, declarations, runtime and the TypeScript version pinned in `docker/typehelm.lock.json`.
Both targets use Node 24 and the Agave 3.1.10 SDK on linux/amd64. BuildKit downloads platform-tools
v1.52 for v0 through v2 or LLVM from v1.56 for v3. Each target has a separate cache tag.
Later builds reuse an image when its labels match the target, compiler, Dockerfile and dependency lock.
Programs compile offline with read-only sources and a writable output directory.
Imports must stay within the mounted project root or the entry file's directory for a standalone build.

Keep the compiler checkout, program source and `<name>.build.json` together. The manifest records
`compilerPackage` as `@typehelm/cli`, the compiler version and the original source hashes.
`container.typehelm.sha256` identifies the exact compiler files. A matching native Docker manifest
requires the same compiler digest, Dockerfile and lock. Rebuild from the original checkout if they differ.

### Reproducing historical TypeSOL builds

When the manifest matches the binary and identifies TypeSOL, `verify --docker` selects the legacy
image automatically. This also covers older manifests without a compiler package name. To select an
upstream release explicitly, run `typehelm build counter.ts --docker --typesol-version 0.51.0`.
This uses `docker/Dockerfile.typesol` and the `typesol-build` image. The legacy recipe can map TypeHelm
imports in a temporary copy. Only those builds record the mapped hashes in `typehelmImports`.

| Legacy option | Effect |
| --- | --- |
| `--typesol-version <v>` | Select an upstream compiler with a release record, starting at 0.43.0. This overrides automatic compiler selection. |
| `--release-record <file>` | Check the legacy tarball against a specific release record. The record selects the version unless a flag or matching deployment manifest specifies one. If you omit this option, the CLI uses a bundled record or fetches it from the upstream repository. |

Without Docker, with its daemon stopped or when the image build fails, `--docker` is an error and nothing is built;
it never falls back to the local toolchain. `TYPEHELM_DOCKER_CPUS` and `TYPEHELM_DOCKER_MEMORY` (e.g. `2`, `4g`) limit
the build container on a shared machine. Why one platform: [stability.md](stability.md#what-builds-the-same-bytes-where).

## typehelm.json

See the [migration guide](migration.md) for environment aliases, artifact labels and existing clients.

The CLI also reads legacy `typesol.json` projects. Keep a single configuration per directory.
`typehelm new` updates the existing file and preserves legacy imports.

```json
{
  "programs": { "vault": { "path": "programs/vault.ts", "address": "…recorded on first build…" } },
  "out": "target",
  "sbpf": "v0"
}
```

`"clone": ["<address>", …]` lists the cluster accounts `typehelm clone` copies for the tests, and `"accounts"` where
they are kept (default `tests/accounts`). `"programs": { "vault": "programs/vault.ts" }` (a plain path) is accepted too. Keep `target/deploy/*-keypair.json`
safe and out of git: it is the program's address, and it is needed to deploy it again. A clone without
it still builds and tests (`npm test` builds first) at the recorded address; deploying needs it.

## Editor

For VS Code, the [TypeHelm extension](https://github.com/MMO-Coin/TypeHelm/releases/tag/vscode-v0.2.0) checks unsaved programs, shows
signatures from the installed SDK and offers quick fixes with Ctrl+. (Cmd+. on macOS). Open a trusted
project folder and install its dependencies. TypeHelm 0.57.0 or later supplies spelling and bigint edits.
The extension works alongside the TypeScript plugin. You can also use the plugin on its own.

Version 0.2.0 adds **Build Project**, **Build and Run LiteSVM Tests** and **Go to Next Error**.
Open a TypeScript file in a trusted project to use the toolbar. Install the toolchain and test dependencies first.
The test command builds every configured program and runs the project's full Vitest suite.

`typehelm init` projects load `typehelm/ts-plugin` from `programs/tsconfig.json`: besides TypeScript's errors, the editor
underlines what the TypeHelm compiler refuses (an unsupported construct, a constraint that cannot hold…), for the text
being edited (unsaved changes in every open file), once TypeScript itself has nothing to report. It checks the program
entries listed in `typehelm.json` and shows each problem in the file it is in, the entry or any file it imports. The
compiler runs inside the editor's TypeScript server once it has loaded (a check takes milliseconds; the first ones run
`typehelm check --json --files` as a child process). Editors load tsconfig plugins from the project's own TypeScript:
`typehelm init` writes `.vscode/settings.json` so VS Code offers to switch to it ("Use Workspace Version"). To add the
plugin to an existing project:

```json
{ "compilerOptions": { "plugins": [{ "name": "typehelm/ts-plugin" }] } }
```

