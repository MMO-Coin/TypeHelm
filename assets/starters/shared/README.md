# __APP__

__DESCRIPTION__

This starter runs the compiled Solana program in LiteSVM on your computer. Each reset creates a new local ledger. The app never submits to a public cluster. Use this example for development only. It has not been audited for real funds.

## Run locally

Use Node.js 22.12 or newer on Linux or macOS. On Windows, install and run inside WSL2.

```sh
npm install
npx --no-install typehelm doctor --fix
npm test
npm run typecheck
npm run dev
```

Open http://127.0.0.1:4173. Set PORT to use another port. The server hosts one session at a time. Refreshing the page resets it. Leave the server bound to loopback.

The default wallet holds disposable test funds. To try an external signer, select a Wallet Standard account that supports solana:localnet and version 0 signing. Use a test account, check the transaction in your wallet and decline unexpected prompts. Some wallets cannot simulate transactions for an in-memory ledger. Reset to the demo wallet in that case.

Edit `programs/__PROGRAM__.ts` and restart the server. The build writes the IDL, binary and typed client to `target/__PROGRAM__/`. Keep the program keypair under `target/deploy/` private. The UI in `app/main.js` sends form values to `app/server.ts`. The server builds each instruction with the generated client in `app/scenario.ts`. Tests in `tests/__PROGRAM__.test.ts` exercise the same actions. All SOL amounts use lamports.

## Try it
