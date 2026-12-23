# TypeHelm security

TypeHelm is an independent MMO fork of TypeSOL. Its compiler and runtime have no independent audit.
Use [private reporting](#reporting-a-vulnerability) for suspected security issues.

## Status

**Fixed in 0.54.0.** With CLI 0.53.0, some SBPF v3 programs that use wide multiplication or shifts,
including some calls to `mulDiv` and `mulDivCeil`, can fail at runtime. Version 0.54.0 corrects how the
helpers return results. [Rebuild affected programs](docs/cli.md#sbpf-v3) with the new
CLI and repeat execution tests before deployment.
Updating a local CLI does not change a deployed program.

**Opt-in features.** The direct SBPF v3 backend and its optional raw layout are experimental.
Check the [build manifest and account layout](docs/security-model.md#sbpf-v3-builds).
The [vault tests](https://github.com/MMO-Coin/TypeHelm/blob/main/benchmarks/phase12/scale-v3/vault.csv) verify account contents after
success and failure. These tests cover specific inputs and do not establish that a
program is safe to deploy.

## Upstream TypeSOL review history

- The compiler, runtime and tooling have been through internal security reviews by the maintainers. The latest, of
  0.44.0 on 2026-11-11, found defects in the compiler (wrong token-wrapper instruction data, and a reference that could
  outlive a resize and reach another record) and a latent one in the runtime; they are fixed in 0.44.1. The one
  before it, of 0.43.0, found defects fixed in 0.44.0 (one of them could break an authorization check in a helper).
  0.45.0 to 0.51.0 have had no security review. They add, among others,
  `runtime/typesol_builtins.c` (the compiler builtins as TypeSOL's own C, 0.45.0), `transferCheckedWithHook`,
  `EVENT_AUTHORITY_CHECK` and the reads of processed sibling instructions (0.48.0), `zeroData`, `log64`,
  `PANIC_STYLE = "solana-1.18"`, `executable` on remaining accounts and lamport writes on remaining accounts under
  `NATIVE_ACCOUNT_WRITES` (0.49.0), `copyData`, `getReturnData()`, `PANIC_STYLE = "pinocchio"` and whole values
  copied and zeroed by the memory syscalls (0.50.0), and the base58 text of keys from a table, derivations without
  the run-time seed-limit check, object-type structs, `extends`, struct spreads, labels, logical assignment and the
  stack layout the build chooses for a program that does not fit (0.51.0).
  **Rebuild and redeploy programs built before 0.44.1**;
  [docs/security-model.md](docs/security-model.md#status) gives the status, its sections on each review say how to
  tell whether a program was exposed, and [docs/audit.md](docs/audit.md#earlier-reviews) what each review did and did
  not cover. Every release is covered by execution tests, differential tests against Anchor, and randomized tests.
  **TypeSOL has not been audited by an independent firm.** Do not put significant value behind programs built with it
  until an external audit of the compiler and runtime is published, and audit your own programs as you would any
  Solana program.
- The tests cover binaries built with the toolchain a release declares as tested (Agave 3.1.10, platform-tools v1.52
  for this one). `typesol build` warns about another one, `--toolchain-strict` refuses it, and each build records its
  toolchain in `<name>.build.json`: keep that file with every deployment.
- From 0.43.0 on, `releases/<version>.json` records the published npm tarball (its shasum, integrity and every file's
  sha256), packed from a clean export of the release tag; `node scripts/release-check.ts <version> --verify --registry`
  compares it with the registry.
- Only the latest 0.x release receives security fixes, as fix releases (below).
- What a compiled program can rely on is specified in [docs/security-model.md](docs/security-model.md); the package
  for an external audit is [docs/audit.md](docs/audit.md).

## Fix releases in TypeSOL

From 0.44.0 on, a release that only fixes soundness or security defects is published as a patch of the latest minor
release (0.44.0 → 0.44.1), so a team can take the fix without taking new features:

- it adds no language surface (nothing new in `lib/typesol.d.ts`, no construct accepted that was refused) and changes
  no account layout, IDL or error code beyond what the fix itself needs;
- a program it refuses or builds to another binary is one the defect touches, and the CHANGELOG says which;
- its release notes carry the binary diff against the previous release (the previous release's sources built by both
  packages, `typesol-<version>-binary-diff.txt`; see [docs/testing.md](docs/testing.md#reproducing-a-release)), so a team can see whether
  their program's binary changes.

Fixes go to the latest minor only; older minors are not maintained. A fix that needs a language or layout change
comes in the next minor. 0.44.0 itself is a minor release: besides the fixes from the 0.43.0 review it has behaviour
changes (new compile errors, `deploy` refusing to run without a cluster).

## Reporting a vulnerability

Report TypeHelm issues privately through [GitHub security reporting](https://github.com/MMO-Coin/TypeHelm/security/advisories/new)
when available. If you cannot access the form, ask an MMO maintainer for a private channel before sharing details.
Include a minimal reproduction, commit and toolchain version. Leave out wallet keys and RPC credentials.


## What counts

Anything where a program compiled by TypeHelm behaves differently from its source and the documented semantics
in a way an attacker can use: missing or bypassable account checks, memory safety in the runtime, wrong
arithmetic, IDL/encoding mismatches, unsafe defaults in the CLI. Bugs in programs written with TypeHelm are the
responsibility of their authors, unless the language made the safe version impossible or misleading.

## Transaction planning

Report any case where a planner exceeds an explicit fee cap, a retry changes an approved message,
or private delivery sends a transaction to a public endpoint. Share a redacted reproduction with
synthetic accounts. Never attach signed transactions.

Review the final instructions, accounts, minimum output, fees and tips in your wallet.
Pool listings and fee history are estimates. Use an RPC you trust for simulation, including
when you plan to submit privately. Simulation can reveal the trade to the RPC operator.
