# TypeHelm for Solana

Check a Solana program as you type, build it and run its LiteSVM tests in VS Code. The extension uses the CLI installed in your project. Builds and tests start only when you ask.

## Try it

1. Install the local VSIX with **Extensions: Install from VSIX**. Open a trusted project folder that contains `typehelm.json` or `typesol.json`. Install the project's dependencies first.
2. Open a program under `programs/`. In the counter starter, change `counter.count += by;` to `counter.count += 42;`.
3. Press **Ctrl+.** (macOS **Cmd+.**) on the error. Choose **TypeHelm: Replace 42 with 42n**. The editor applies the change to your buffer. You can undo it before saving.

Type `mulDi` in an expression to see the installed SDK's matching functions. Select the TypeHelm completion for `mulDiv` to add the import. Hover over an imported name to read its signatures. TypeHelm keeps your existing `typesol` or `typehelm` import spelling.

## Checks and fixes

The extension checks configured programs and relative imports as you type, including unsaved edits in open modules. It displays errors in open program files. TypeScript and the existing `typehelm/ts-plugin` can stay enabled. If either already marks the same position, TypeHelm still offers its quick fixes.

Use **TypeHelm: Check Active Program** to run a check immediately. The **TypeHelm** output channel reports missing dependencies and configuration problems. Set `typehelm.checkOnChange` to `false` for manual checks only. Set `typehelm.delay` to change the pause after typing (350 ms by default).

Use TypeHelm 0.57.0 or later for compiler suggestions. Earlier CLIs that support `check --json --files` can still report errors. The extension uses local package aliases in the workspace and requires a trusted file workspace with a desktop or remote Node extension host. Open the repository root when dependencies are hoisted. Web-only editors and global CLI installs are unsupported.

## Build a project and find a failing test

Open a TypeScript file in the project. Use the editor toolbar or search for these commands in the Command Palette.

* **TypeHelm: Build Project** (tools) checks every configured program and builds the project. A compiler error stops the build.
* **TypeHelm: Build and Run LiteSVM Tests** (beaker) builds first, then runs the project's full Vitest suite. This includes any other tests the project defines. Review its code and configuration before you trust the workspace.
* **TypeHelm: Go to Next Error** cycles through compiler and test errors in this project. For a failed assertion, the editor uses the stack location in the test file when available, then the test declaration. Open **Problems** to choose a specific error or **Output > TypeHelm** for the run log.

Save edited project files when prompted. You can cancel from the progress notification. Editing source during a run cancels it. The first build can update your project configuration and create a program keypair in the output directory. Keep that keypair private. The extension has no deploy command.

Install the build toolchain before you start. With TypeHelm 0.56.0 or later, the extension passes `--no-setup` to avoid automatic downloads. Tests also need Vitest and the project's LiteSVM dependencies. On Windows, use **WSL: Reopen Folder in WSL** and install the Linux dependencies there for native LiteSVM.

## Build and test the extension

Run `pnpm install --frozen-lockfile` and `pnpm build` at the repository root. Then run the following commands from `packages/vscode`.

```sh
npm test
npx --yes @vscode/vsce@4.1.1 package --no-dependencies
```

The package includes the repository's pinned TypeScript parser and its license. To run the editor integration test, open a disposable, trusted counter starter with dependencies installed. Launch VS Code with `--extensionDevelopmentPath` pointing to this folder and `--extensionTestsPath` pointing to `test/host.cjs`. The test changes the counter in memory and reverts the buffer.
