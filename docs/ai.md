# Writing TypeHelm with an AI agent

TypeHelm accepts a subset of TypeScript. The project rules explain when to use bigint literals,
how to access lists and how to check a program before building it.

## The rules in the project

`typehelm init` writes the rules an agent needs into the project:

| File | Read by |
| --- | --- |
| `AGENTS.md` | Codex, Cursor, Zed, Aider and other agents that read AGENTS.md |
| `CLAUDE.md` (`@AGENTS.md`) | Claude Code |
| `.cursor/rules/typehelm.mdc` | Cursor (always applied to `programs/` and `tests/`) |

They say what ordinary TypeScript habits break (bigint integers, imports from `"typehelm"`, no `throw` / `async` /
`class`, `Mut<T>` for an account that changes, `.get(i)` / `.set(i, v)` on lists) and how to check and test. Keep your
own project notes below them in AGENTS.md. `typehelm init --no-agent-files` leaves these files and the MCP
configuration below out.

## llms.txt

[llms.txt](../llms.txt) indexes the documentation. [llms-full.txt](../llms-full.txt) includes the project rules,
setup instructions and language reference. Both files ship with the local package.

## Errors an agent can fix by itself

`typehelm check --json` prints `{ "ok": false, "diagnostics": [...] }`; each diagnostic has `file`, `line`, `column`,
`length`, `message` and, for the usual mistakes, `hint`: what to write instead ("integers (u64, u32, i64 …) are bigint
in TypeHelm: write 1n, not 1, and take u64, not number"). An agent can loop on check → edit → check without building.

## The MCP server

`typehelm mcp` serves the [Model Context Protocol](https://modelcontextprotocol.io) on stdio. `typehelm init` writes
`.mcp.json` (Claude Code) and `.cursor/mcp.json` (Cursor) that start it with `npx --no-install typehelm mcp`: the
project's own copy, after `npm install`. `--no-install` matters: `typehelm` is not the npm package's name, and without
it npx would fetch whatever package is published as `typehelm` when the project's copy is missing. Other clients take
the same command, run in the project directory:

```json
{ "mcpServers": { "typehelm": { "command": "npx", "args": ["--no-install", "typehelm", "mcp"] } } }
```

From the built TypeHelm checkout, run `node dist/bin.js mcp`.

| Tool | What it does |
| --- | --- |
| `check` | type-checks a program (`file`, or `source` text) and returns the diagnostics with their hints |
| `idl` | the Anchor-compatible IDL the program compiles to |
| `docs` | searches the docs and returns the best-matching sections |
| `rules` | the rules above |

Building and testing stay in the shell (`npm test`, `npx --no-install typehelm build`): they need the platform-tools and write
files, which an agent should do in the open.
