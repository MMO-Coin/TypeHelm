# create-typehelm

Start a Solana program in TypeScript with a working LiteSVM test. Choose a counter, a SOL vault, an SPL escrow or one of [eight full-stack applications](https://github.com/MMO-Coin/TypeHelm/blob/main/docs/applications.md).

With Node.js 22.12 or newer, run the wizard in your terminal.

```sh
npm create typehelm@latest
```

Add `--agent-files` to include [project settings for Codex, Claude Code and Cursor](https://github.com/MMO-Coin/TypeHelm/blob/main/docs/ai.md). Generation, compilation and test execution through MCP require explicit opt-in.

For a script, pass the directory followed by `--` and the wizard options.

```sh
npm create typehelm@latest my-app -- --yes --template vault --name treasury
```

Use a new or empty directory. The wizard asks before writing files. With `--yes`, the defaults are a counter in `my-app`, no AI editor files and an npm install with lifecycle scripts disabled. Add `--agent-files` for editor rules and MCP configuration or `--no-install` to generate files only.

The initializer checks the program after installing dependencies. In the new folder, run `npx --no-install typehelm doctor --fix` to prepare the compiler, then `npm test` to run the LiteSVM test. On Windows, use WSL2 for LiteSVM.

Run `npm run studio` to inspect account changes and compute units as you edit the program. Use `npm run audit` to review account declarations and `npm run fuzz -- --seed 42 --runs 32` to repeat the starter's checks with generated inputs. See [local program checks](https://github.com/MMO-Coin/TypeHelm/blob/main/docs/cli.md#local-program-checks) for coverage and limits.

To try a full app, run `npm create typehelm@latest my-game -- --yes --template gaming-rewards`. In the project folder, prepare the compiler as above and run `npm run dev`. Redeem XP in a local LiteSVM ledger with the demo wallet. No public RPC is needed.

See the [TypeHelm quick start](https://github.com/MMO-Coin/TypeHelm#quick-start) for toolchain setup.
