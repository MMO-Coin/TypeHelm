# Deploy to mainnet

This guide documents the original TypeSOL deployment workflow. The TypeHelm fork has no independent
audit. Test locally first. Local and Docker builds accept both `"typehelm"` and `"typesol"` imports.

From an empty directory to a program on Solana mainnet-beta: create, test, deploy, publish the IDL, then check that
the deployed binary is the one your source builds. The program here is the counter that `typehelm init` creates
(11,400 bytes, 11.1 KiB, built with TypeSOL 0.45.0 and platform-tools clang 20.1.7 for SBPF v0; other versions differ
slightly); the local build steps also apply to TypeHelm projects.

**Before you deploy anything that holds value.** TypeSOL has had internal security reviews by its maintainers, not an
independent audit ([status](security-model.md#status)). Do not put significant value behind a program built with it
until an external audit of the compiler and runtime is published, and audit your own program as you would any Solana
program.

You need Node.js 22.12 or later and the Agave CLI with platform-tools (see the README's [Quick start](../README.md#quick-start)).

**The toolchain you deploy with.** The binary is what the platform-tools' clang makes of the generated C, so the
toolchain is part of what you trust. Deploy with the one TypeSOL is tested with (Agave 3.1.10, platform-tools v1.52;
`typehelm doctor` says whether yours is, and `typehelm deploy --toolchain-strict` refuses another). The host does not
matter from 0.45.0 on: with the same TypeSOL and toolchain a program builds to the same bytes on macOS arm64, Linux
arm64 and Linux x86_64 (measured with 0.45.0 over the 76 programs then in the sources for SBPF v0 and 14 for v1 and v2; up to 0.44.1 a program with
128-bit or signed division did not, [stability.md](stability.md#what-builds-the-same-bytes-where)). For a program others should be able to verify, build
it with `--docker` (step 2) all the same: a pinned linux/amd64 container that anyone can rebuild, so the whole
environment is one recipe. Keep
`target/my_app/my_app.build.json` with each deployment, next to the commit you deployed: it records the compiler,
TypeScript, clang and platform-tools versions, the host, the container when there was one, and the deployed bytes'
sha256. Step 6's `verify` matches only when it rebuilds with the same compiler version and toolchain (and, for a program
with 128-bit or signed division built with 0.44.1 or earlier, the same kind of host), and on a mismatch `--manifest`
with that file shows what differs.

## 1. Create and test

```sh
# From the built TypeHelm checkout
node dist/bin.js init ../my-app
cd ../my-app
npm install
npm test
```

`npm test` runs `tests/my_app.test.ts` in LiteSVM: it compiles the program and calls it, with no validator or SOL.
Write your program in `programs/my_app.ts` and keep the tests passing before you spend anything.

## 2. Build

```sh
npx --no-install typehelm build
```

This writes `target/my_app/`: the program (`my_app.so`), its Anchor IDL (`my_app.json`), a TypeScript client
(`my_app.client.ts`) and the generated C. The first build also creates `target/deploy/my_app-keypair.json`, the
program's address, and records the address in `typehelm.json`.

**Back up `target/deploy/my_app-keypair.json` now.** It is not committed (`.gitignore`), and without it you cannot
redeploy to that address.

### Reproducing a build with Docker

Run the native TypeHelm compiler in a local linux/amd64 image with the pinned toolchain.

```sh
npx --no-install typehelm build --docker
```

The first build downloads the base images, Agave, platform-tools and TypeScript. The CLI supplies the
compiled TypeHelm modules and runtime from the installed package. The program builds offline with the
project mounted read-only. Both import names work directly.

Save the program source, the TypeHelm checkout and `my_app.build.json`. The manifest identifies the
compiler files by `container.typehelm.sha256` and records the Dockerfile, dependency lock and toolchain.
See the [Docker options](cli.md#build---docker-and-verify---docker) for details.

Deploy that `my_app.so` with the Solana CLI, `solana program deploy target/my_app/my_app.so --program-id
target/deploy/my_app-keypair.json --use-rpc` (with your `--url`). What replaces the container build: `typehelm deploy`
(`--dry-run` included) and `typehelm build` without `--docker`, which build again with your local platform-tools and
overwrite it; and `npm test` once the program's sources, SBPF version or address changed, which rebuilds it locally
and says so (`note: … held a --docker build that is out of date`). What does not: `npm test` while the sources are
the ones `my_app.build.json` records and the `.so` is the one it records, on any host: the tests then run the
container's binary. After a local build, `typehelm build --docker` again before deploying. Commit the source, keep
`my_app.build.json`, and publish the commit and that file with the program id.

For a historical TypeSOL deployment, keep its original source and release record. An explicit
`--typesol-version <v>` selects the legacy compiler. Use `--release-record <file>` to provide the record
locally if needed.

## 3. A wallet with SOL

```sh
solana-keygen new -o ~/.config/solana/deployer.json
solana config set --url mainnet-beta --keypair ~/.config/solana/deployer.json
solana address
```

Send SOL to that address. Most of what a deploy costs is rent for the program's bytes, which you get back if you
ever close the program:

```sh
solana rent $(wc -c < target/my_app/my_app.so)
```

For the counter that is about 0.080 SOL (rent is (128 + size) × 6,960 lamports at the current rate: 80,234,880
lamports for 11,400 bytes; the program data account holds 45 bytes more). During the deploy the program is first
written to a buffer account that holds the same amount again; it is returned when the deploy finishes. Fund about
twice the rent plus 0.01 SOL for fees: 0.17 SOL for the counter.

The public mainnet RPC is rate-limited; for deploys, set `--url` (or `solana config set --url`) to your RPC
provider's endpoint.

## 4. Deploy

```sh
npx --no-install typehelm deploy --dry-run   # builds and prints the solana command it will run
npx --no-install typehelm deploy
```

It runs `solana program deploy` at the address in `target/deploy/my_app-keypair.json`, with your wallet as payer and
upgrade authority, and prints the program id. Deploying again upgrades the program in place.

If a deploy stops part-way, the buffer stays behind with its SOL. The error prints the buffer's address; recover it
with `solana program close <buffer address>`, or list yours with `solana program show --buffers`.

## 5. Publish the IDL

```sh
npx --no-install typehelm idl publish
```

It writes the IDL to the Program Metadata program, signed by the upgrade authority, where Anchor clients and
explorers look for it. It costs a few thousandths of a SOL of rent.

## 6. Verify

```sh
npx --no-install typehelm verify my_app
```

`verify` rebuilds the program from `programs/my_app.ts`, reads the deployed one at the address in `typehelm.json` from
the cluster in your Solana CLI config, and compares the bytes. `match` means anyone with your source and the same
compiler version and toolchain gets exactly the program on chain (from 0.45.0 on, on any of the hosts measured: macOS arm64, Linux arm64 with the platform-tools `linux-aarch64` package as in [troubleshooting.md](troubleshooting.md#linux-arm64-the-agave-installer-fails-with-a-404), Linux x86_64; with 0.44.1 or earlier, a
program with 128-bit or signed division also needs the same kind of host). It also prints the upgrade authority and checks the IDL you published in step 5.

A match says only that the deployed bytes are what this source and this compiler build. It does not say that the
program, or the compiler, is correct, and it does not hold after the next upgrade: whoever holds the upgrade authority
it prints can replace the program at any time.

### Verifying someone else's program

With the source at the deployed commit, the program id and, ideally, the deployer's `<name>.build.json`:

```sh
git clone <repository> && cd <repository> && git checkout <commit>
npx --no-install typehelm verify my_app --address <program id> --url mainnet-beta --docker --manifest my_app.build.json
```

`verify --docker` selects the compiler using the manifest whose binary hash matches the deployed bytes.
For TypeHelm, use the checkout that produced the recorded compiler digest. For TypeSOL, the CLI
rebuilds with the recorded upstream release. Without a matching manifest, the default is TypeHelm.
Use `--typesol-version <v>` to select an older release explicitly.

A match prints the compiler identity, source revision when available, toolchain and repeat command.
The local Docker image ID can differ across machines. Compare the Dockerfile and compiler hashes.
Exit code 0 means a match and 3 means a mismatch. See [troubleshooting](troubleshooting.md) for
historical 0.44.x builds that depend on the host architecture.

## 7. Call it

`target/my_app/my_app.client.ts` builds the program's instructions on `@solana/kit`; see [client.md](client.md).

## Later

- **Upgrade it.** `typehelm deploy` again replaces the code at the same address; the accounts keep their bytes. If an
  account struct changed, existing accounts do not match it. Only the size is checked (at least the struct's): a field
  added fails with 3003 on an account exactly the old size. On one created with spare space or grown since, it passes
  with no error: an appended field reads the spare bytes (zero unless written), and an inserted one makes the fields
  after it read other fields' bytes. A field removed from the middle, or moved, also reads other fields' bytes without
  an error. Migrate the accounts ([migrating an account](language-accounts.md#migrating-an-account)).
- **Freeze it.** `solana program set-upgrade-authority <program id> --final` makes the program immutable. It cannot
  be undone.
- **Close it.** `solana program close <program id> --bypass-warning` returns the rent to the authority. The program
  id can never be used again.

A worked example: the official escrow, deployed to mainnet in TypeSOL, Pinocchio, native Rust and Anchor, with every
transaction linked, is in the README's [On mainnet](../README.md#on-mainnet) section.
