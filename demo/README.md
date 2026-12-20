# MMO XP on Solana devnet

The [reward program](../playground/reward.ts) gives a player 100 XP once.
The [first transaction](https://explorer.solana.com/tx/2nKBYbxnPF1mc87WCMvY7drJ9c5coFjgRqjiSZXejB7vzbzLm7rsVwxEZ39kB2NE8Q9bHP8xsuBV9vVDEKAaMxBu?cluster=devnet)
created the public player and claimed the XP. The browser uses TypeHelm's generated client to read
that player and simulate a second claim. It never signs or sends a transaction. XP is just a number in
the player account. No wallet, token or faucet funds are needed to run the demo.

## Run the web demo

Use Node 24 and pnpm 11 from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm demo
```

Open the local URL printed by Vite. To make a single HTML file, run `pnpm demo:build` and open
`out/xp-web/index.html`. Both commands generate the client from the [saved IDL](evidence/reward.json).
The web build needs no Solana SDK.

Choose **Check duplicate claim**. The client checks the devnet genesis hash, derives the player
address, checks its program and layout, and reads the owner, XP and claim flag. It simulates the
claim with the public owner's address, expects `AlreadyClaimed` (6001), then reads the account again.
The player should still have 100 XP. If devnet is unavailable or the state changes, the page labels
the [saved receipt](evidence/devnet.json) separately. The receipt records what happened at slot
535,199,888. Devnet can reset and the program is upgradeable.

[Program](https://explorer.solana.com/address/5ek4yiDVG1MaUPNf5By5xadsgujRr9P4Svq2oPagRVsR?cluster=devnet)
· [Player](https://explorer.solana.com/address/2bhNamfjRQFbvQDMcui6QuZSrzBfKhF68bzk9CsRD8Vg?cluster=devnet)
· [Deployment](https://explorer.solana.com/tx/4EiUNE8drjgmtzUmpaNkSzzMaJGXxyHtPJPG4FTKfWkD8WJswSBAsLRXPTLsRLdhp1ehRWpKqmWCwb1fsoE69BZh?cluster=devnet)

## Reproduce the devnet binary

Devnet rejected the default v0 deployment during simulation. See
[SIMD-0500](https://github.com/solana-foundation/solana-improvement-documents/blob/main/proposals/0500-disable-deployment-of-sbpf-v0-v1-v2.md)
for the deployment change. The demo uses an isolated v3 build. TypeHelm 0.52.0 still generates
the C, IDL and client using [the normal configuration](typehelm.json). The [build script](../scripts/build-xp.sh)
recompiles that C with two [static syscall bindings](reward-v3.c) and a [v3 linker script](sbpf-v3.ld).
These files cover this program only. The CLI, Docker image and [local benchmarks](../docs/testing.md#published-cli-comparison)
keep their existing targets.

Start with the normal Linux x64 build tools (Agave 3.1.10 and platform-tools v1.52) and the checkout
built above. Extract LLVM from [Anza platform-tools v1.56](https://github.com/anza-xyz/platform-tools/releases/tag/v1.56)
in a separate directory. Run these commands from the repository root in Bash.

```sh
tools=$(mktemp -d)
curl -fL https://github.com/anza-xyz/platform-tools/releases/download/v1.56/platform-tools-linux-x86_64.tar.bz2 -o "$tools/platform.tar.bz2"
echo "afdad6e0672942b00d69fc51ebde0d182c9b9ed21e078357fcedb50f921dae2d  $tools/platform.tar.bz2" | sha256sum -c -
tar -xjf "$tools/platform.tar.bz2" -C "$tools" --wildcards '*llvm/*'
export TYPEHELM_V3_LLVM="$tools/llvm"
bash scripts/build-xp.sh
pnpm exec vitest run test/cli/xp-demo.test.ts
```

The script checks the inputs and the 8,608-byte v3 binary against the [manifest](evidence/manifest.json).
With `TYPEHELM_V3_LLVM` set, the tests exercise both targets and the release preflight rebuilds v3.
To check the actual deployment, use the following read-only comparison with a v3-capable Solana CLI
(we used Agave 4.5.0). A normal v0 build produces a different file.

```sh
solana program dump 5ek4yiDVG1MaUPNf5By5xadsgujRr9P4Svq2oPagRVsR demo/target/devnet.so --url https://api.devnet.solana.com
cmp demo/target/reward-v3.so demo/target/devnet.so
```
