# Full-stack application starters

Use Node.js 22.12 or newer on Linux, macOS or WSL2. The wizard in create-typehelm 0.4.0 uses TypeHelm CLI 0.60.0. Pick an app interactively or pass its exact name.

```sh
npm create typehelm@latest my-app -- --yes --template staking
cd my-app
npx --no-install typehelm doctor --fix
npm run typecheck
npm test
npm run dev
```

Open http://127.0.0.1:4173. Stake the suggested amount, click **+5 slots** twice and redeem the position. The demo wallet pays the simulated fee. You can see the slot, account values and compute units in the browser. Reset to restore the initial state.

## Choose a template

| Template | Try this first | What the program checks |
| --- | --- | --- |
| `token-launchpad` | Buy ten whole tokens, then lower your spending limit. | A fixed SOL price, available supply and the buyer's token account |
| `staking` | Stake, wait ten simulated slots and redeem. | The named staker, agreed deposit and unlock slot for a prefunded reward |
| `nft-marketplace` | Buy a unique SPL token held in escrow. | Supply one, zero decimals, revoked mint and freeze authorities, price and delivery |
| `amm` | Buy tokens with SOL, then sell some back. | The single LP's vault, a 30 bps fee and a minimum output in both directions |
| `vesting` | Advance five slots, claim and try claiming again. | The beneficiary and the unclaimed fraction of a twenty-slot grant |
| `dao` | Vote, advance twenty slots and finalize the proposal. | One ballot per member and a two-of-three majority |
| `payment-gateway` | Pay invoice 42 twice. | Exact payment to the merchant and a persistent receipt that prevents reuse |
| `gaming-rewards` | Redeem two badges for 200 XP. | Game-signed rounds in sequence and enough XP for each redemption |

## Edit the app

In a new starter, run `npm run studio` to open [Dev Studio](cli.md#dev-studio) on port 4174 with the
same scenario and its own local ledger. Use it to inspect account changes and compute use while editing the program.
The original app on port 4173 keeps its own state.

- Change the program in `programs/`. Restart `npm run dev` to rebuild the binary, IDL and typed client under `target/`. Back up the keypair in `target/deploy/` privately.
- Edit `app/scenario.ts` to change the starting accounts, instruction builders or values shown in the browser. The tests use the same scenario. The local UI is plain HTML, CSS and JavaScript.
- Use `typehelm init my-app --template amm` to write files without installing dependencies. Run `npm install` inside the project before setup. For a program without the web app, use the counter, vault or escrow starter. See the [CLI reference](cli.md#typehelm-create).

## Wallets and limits

The server binds to 127.0.0.1, hosts one in-memory ledger and serves only the UI files. Set `PORT` to change the port. Keep it local. Refreshing or connecting a wallet resets the session for all tabs. The server never asks for a wallet secret.

The disposable wallet works without a browser extension. For an external signer, use a test account in a Wallet Standard wallet that advertises `solana:localnet` and v0 transaction signing. Check each request in your wallet. The server checks the returned message against the pending action and sends it to LiteSVM. Some wallets require a live simulator and may decline these requests.

These examples are unaudited and use simulated balances. They include no live RPC, token listings, external art verification, validator delegation or treasury execution. Use a trusted classic SPL mint in token examples. Review authorities, token extensions, rent, economic assumptions and access controls before adapting any program for real assets.
