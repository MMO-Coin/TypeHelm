# TypeHelm playground

Try the [counter](counter.ts) or the [one-time MMO reward](reward.ts). The reward is an XP field on a local player account. No tokens, wallet connection or network transactions are involved.

## Replay a test without installing tools

[Download the source ZIP](https://github.com/MMO-Coin/TypeHelm/archive/refs/heads/main.zip), unpack it and open `playground/index.html` in a browser. Keep the other files in the same directory.

1. Pick **Counter** or **MMO reward**. Choose a value under the editor to load the matching TypeScript and LiteSVM result.
2. Compare the account values. Error 6000 means a different signer tried to change the account. Error 6001 means the same player tried to claim twice.
3. Select **Type error** to see what happens when a bigint literal loses its `n`. Restore a valid value, then open **IDL** to inspect the instructions and accounts.
4. Select **Download ZIP**. Unpack the project and run `npm install` and `npm test` with the [native tools](../README.md#quick-start) installed.

Offline replay matches the exact recorded source. A custom edit clears the previous result and download. Use the local runner below to test other edits.

## Compile your edits locally

From the repository root with [Node, pnpm and Agave installed](../CONTRIBUTING.md#setup), run

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm playground
```

Open the printed loopback URL. Change the amount in `increment` or `claim` and click **Run tests**. The server builds the single file with the local TypeHelm compiler and runs a fixed scenario in a fresh LiteSVM. Keep the instruction names and account schema so the test can call your program. Use only your own trusted source. Keep the server on your machine and stop it with Ctrl+C when finished.

The example uses a fixed local program address for the IDL. Downloads omit addresses and keys. A fresh build creates a new keypair. Downloads pin the published npm package so they work before the next release. Check the CLI version in the ZIP before comparing builds.

## Reproduce the recordings

Run `pnpm playground:build` after changing a program, scenario or download template. Review the change to `runs.js`. The full release check rebuilds every recording and fails if any result or download differs. Run `pnpm playground:export` to create a single offline page at `out/TypeHelm.html`.
