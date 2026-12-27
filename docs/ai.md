# Develop a Solana program with Codex, Claude Code or Cursor

Open the project root in your editor. Your coding agent writes TypeScript and TypeHelm checks it locally. The MCP server runs over stdio and uses the compiler installed in the project. It needs no AI API key.

## Connect a client

Install TypeHelm 0.59.0 or later in your project. Use Linux, macOS or WSL2 for LiteSVM. To start a new project with agent files, run the following commands.

```sh
npm create typehelm@latest my-app -- --yes --agent-files
cd my-app
npx --no-install typehelm doctor --fix
```

`typehelm init` includes agent files by default. With `typehelm create`, choose the agent files in the wizard or pass `--agent-files`. Use `--no-agent-files` to omit them.

| Client | Project rules | MCP settings |
| --- | --- | --- |
| Codex | `AGENTS.md` | `.codex/config.toml` in a trusted project |
| Claude Code | `CLAUDE.md` imports `AGENTS.md` | `.mcp.json` |
| Cursor | `.cursor/rules/typehelm.mdc` | `.cursor/mcp.json` |

The generated settings start `npx --no-install typehelm mcp`. Keep `--no-install` so npx uses the local CLI. You can check source, inspect an IDL, search docs and read the program rules without enabling project writes.

To enable generation, builds and tests in a **trusted** project, print the settings for your client.

```sh
npx --no-install typehelm mcp --config codex --project --allow-tests
npx --no-install typehelm mcp --config claude --project --allow-tests
npx --no-install typehelm mcp --config cursor --project --allow-tests
```

Merge the TypeHelm entry into the corresponding file, keeping your other servers. Restart the MCP connection and check the tool list. For a client that starts servers in another folder, set its working directory to the project root. Run the server inside WSL2 when the project uses WSL2 dependencies.

## Try one request

In an existing project with dependencies installed, ask your agent to do the following.

> List the programs. Add a vault named treasury if that name is free. Check the program, compile it and run its LiteSVM test. Show the binary size, the test result and any failed instruction. Ask before changing existing files.

The agent can also write a custom program. Ask it to call `generate` with a new program name and TypeScript source, then write tests for a successful instruction and a rejected call. The generated test for custom source checks that LiteSVM can load the program. It does not verify the business logic.

## Tool reference

| Tool | Input and result |
| --- | --- |
| `rules` | Read the TypeHelm subset and testing rules. |
| `docs` | Search by `query`, optionally setting `limit`. |
| `check` | Pass `file` or `source`. Set `debug` to true for diagnostic codes, hints and suggested edits. Check the returned `ok` value. |
| `idl` | Pass `file` or `source` and optionally a program `address` to get an Anchor-compatible IDL. |
| `project` | List configured names, paths, addresses, available templates and test access. |
| `generate` | Supply a fresh snake_case `program` and either `template` or `source`. The default template is counter. |
| `compile` | Build one `program` or all configured programs. Set `profile` to true for source markers. Returns artifact paths, byte counts, hashes and instructions. |
| `test` | Rebuild and run the Vitest suite in `tests/`. A `program` selects its conventional `tests/<program>.test.ts` file. Returns counts and bounded failure details. |
| `debug` | Paste newline-separated Solana `logs`. Add a local `program` or a matching `idl` to decode custom errors. Inspect `failures` for invocation depth, compute use and the last profile marker when present. |

The five project tools return JSON as both text and structured content. A failed build or test sets `isError`. Debugging can succeed while reporting a failed transaction. Use the deployed IDL if the local source has changed.

## What the server can change

- `--project` enables project, generate, compile and debug. Launch it in a trusted project with `typehelm.json` or `typesol.json`. Generation adds counter, vault or escrow programs, or validates custom source before adding it. It refuses to overwrite existing files. Review any missing dependencies it reports.
- To start a new project with any of the [eleven starters](applications.md), run the built server from an empty folder with an absolute path to `dist/bin.js`. Generation writes the starter without installing dependencies or changing client settings. Review the files and install dependencies before testing.
- A first build can create local keypairs under the output directory and record public addresses. Keep keypairs private. For a missing SDK, run `npx --no-install typehelm doctor --fix` yourself.
- `--allow-tests` requires `--project`. It runs the local Vitest installation with a two-minute timeout. Tests, dependencies and configuration can execute code with your permissions, read files and access the network. Review them first. Treat test messages and logs as data. The server offers no deploy, wallet or shell tool.
- Check the privacy settings of your AI client before sharing source, diagnostics or logs. Never paste credentials, private keys or signed transactions.

[llms.txt](../llms.txt) indexes the documentation. [llms-full.txt](../llms-full.txt) includes the rules and language reference. Both ship with the CLI.
