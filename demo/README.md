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
for the deployment change. The first deployment used the 0.52.0 compiler and a separate v3 link step.
The files `reward-v3.c` and `sbpf-v3.ld` document that original build. The [saved manifest](evidence/manifest.json)
describes the deployed program. The current compiler writes a separate manifest to
`demo/target/reward/reward.build.json`.

With [Docker](../docs/cli.md#with-docker), build the checkout and run `bash scripts/build-xp.sh --docker`
from the repository root. The script stages the program and public config together because the original
entry is outside the demo directory. It checks the generated IDL and the deployed binary hash.

For a local build, follow the [v3 setup guide](../docs/cli.md#with-a-local-sdk) to build the checkout and set
`TYPEHELM_V3_LLVM`. From the repository root, run the following commands.

```sh
bash scripts/build-xp.sh
pnpm exec vitest run test/cli/xp-demo.test.ts
```

Use a checkout with the history of v0.53.0. The script builds that revision in a temporary
directory to reproduce all 8,608 deployed bytes at `demo/target/reward-v3.so`. It also checks
the current compiler's [8,584-byte build](evidence/rebuild-v3.json) at `demo/target/reward/reward.so`. The v3 arithmetic
helpers changed. With `TYPEHELM_V3_LLVM` set, the tests exercise both binaries and v0.
To check the actual deployment, use the following read-only comparison with a v3-capable Solana CLI
(we used Agave 4.5.0). The default v0 target still produces a different file.

```sh
solana program dump 5ek4yiDVG1MaUPNf5By5xadsgujRr9P4Svq2oPagRVsR demo/target/devnet.so --url https://api.devnet.solana.com
cmp demo/target/reward-v3.so demo/target/devnet.so
```
