# TypeHelm for Solana

Edit a Solana program in TypeScript and see what the TypeHelm compiler would reject before you build. The extension runs the CLI installed in your project. It never installs packages, builds a program or contacts an RPC.

## Try it

1. Install the local VSIX with **Extensions: Install from VSIX**. Open a trusted project folder that contains `typehelm.json` or `typesol.json`. Install the project's dependencies first.
2. Open a program under `programs/`. In the counter starter, change `counter.count += by;` to `counter.count += 42;`.
3. Press **Ctrl+.** (macOS **Cmd+.**) on the error. Choose **TypeHelm: Replace 42 with 42n**. The editor applies the change to your buffer. You can undo it before saving.

Type `mulDi` in an expression to see the installed SDK's matching functions. Select the TypeHelm completion for `mulDiv` to add the import. Hover over an imported name to read its signatures. TypeHelm keeps your existing `typesol` or `typehelm` import spelling.

## Checks and fixes

The extension checks configured programs and relative imports as you type, including unsaved edits in open modules. It displays errors in open program files. TypeScript and the existing `typehelm/ts-plugin` can stay enabled. If either already marks the same position, TypeHelm still offers its quick fixes.

Use **TypeHelm: Check Active Program** to run a check immediately. The **TypeHelm** output channel reports missing dependencies and configuration problems. Set `typehelm.checkOnChange` to `false` for manual checks only. Set `typehelm.delay` to change the pause after typing (350 ms by default).

Use TypeHelm 0.57.0 or later for compiler suggestions. Earlier CLIs that support `check --json --files` can still report errors. The extension uses local package aliases in the workspace and requires a trusted file workspace with a desktop or remote Node extension host. Open the repository root when dependencies are hoisted. Web-only editors and global CLI installs are unsupported.

## Build and test from this repository

Run `pnpm install --frozen-lockfile` and `pnpm build` at the repository root. Then run the following commands from `packages/vscode`.

```sh
npm test
npx --yes @vscode/vsce@4.1.1 package --no-dependencies
```

The package includes the repository's pinned TypeScript parser and its license. To run the editor integration test, open a disposable, trusted counter starter with dependencies installed. Launch VS Code with `--extensionDevelopmentPath` pointing to this folder and `--extensionTestsPath` pointing to `test/host.cjs`. The test changes the counter in memory and reverts the buffer.
