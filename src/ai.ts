// What an AI coding agent needs to write TypeHelm: the rules `typehelm init` puts in AGENTS.md (and CLAUDE.md, Cursor's
// rules), the MCP server configurations it writes, and the llms.txt files built from the docs (scripts/llms.ts).

/** The rules every TypeHelm program follows that a model trained on ordinary TypeScript gets wrong first. */
export const AGENT_RULES = `## Writing TypeHelm

TypeHelm compiles a subset of TypeScript to a Solana program (native SBF) with an Anchor-compatible IDL. Programs live
in \`programs/\`, tests in \`tests/\`; \`typehelm.json\` lists the programs.

- Exported functions are instructions; their parameters are the accounts (\`Signer\`, \`Account<T>\`, \`Mut<T>\`,
  \`Init<T>\`, token accounts, programs) and then the arguments. Account data types are exported interfaces.
- Integers are bigint: \`u8\` … \`u128\`, \`i8\` … \`i128\` (write \`1n\`, never \`1\`; take \`u64\`, never \`number\`).
  Arithmetic is checked: an overflow fails the instruction. There is no floating point.
- Import everything from \`"typehelm"\`: types, and functions such as \`require\`, \`log\`, \`min\`, \`max\`,
  \`fixedArray\`, \`emit\`, \`invoke\`.
- Fail with \`require(condition, MyError.Name)\` (an exported string enum of messages) or \`require(condition, "message")\`.
  There is no \`throw\`, \`try\`, \`async\`, \`class\`, \`console\` or \`Math\`.
- An account the instruction changes is \`Mut<T>\`; one it creates is \`Init<T>\` (\`acct.create(payer, seeds)\`).
- Lists: \`FixedArray<T, N>\`, \`FixedVec<T, N>\`, \`Vec<T>\`; read with \`.get(i)\` and write with \`.set(i, v)\`
  (\`i\` a bigint), not \`xs[i]\`. \`map\`, \`filter\`, \`find\`, \`some\`, \`reduce\` work on them.
- Strings are \`FixedString<N>\` in account data; \`Option<T>\` (\`T | null\`) for optional values.

## Checking your work

- \`npx --no-install typehelm check\` (or \`--json\`) type-checks every program and lists what TypeHelm refuses, each error with a
  \`hint\` that says what to write instead. Fix those first; they are faster than a build.
- \`npm test\` builds the programs and runs \`tests/\` in LiteSVM (an in-process Solana runtime). \`npx --no-install typehelm build\`
  writes \`target/<name>/\`: the \`.so\`, the IDL and a typed client.
- The MCP server (\`npx --no-install typehelm mcp\`, configured in \`.mcp.json\` and \`.cursor/mcp.json\`) gives the same check,
  the IDL and the docs as tools.
- The language reference: \`node_modules/typehelm/docs/language.md\` (after \`npm install\`), or https://github.com/MMO-Coin/TypeHelm/blob/main/llms-full.txt.
`;

/** AGENTS.md for a new project (Codex, Cursor, Zed, and other agents that read it). */
export function agentsMd(name: string): string {
  return `# ${name}\n\nA Solana program built with TypeHelm (https://github.com/MMO-Coin/TypeHelm).\n\n${AGENT_RULES}`;
}

/** Claude Code reads CLAUDE.md, which imports AGENTS.md so the rules are kept in one place. */
export const CLAUDE_MD = "@AGENTS.md\n";

/** Cursor's project rules, always applied to the program and test files. */
export function cursorRule(): string {
  return `---\ndescription: TypeHelm rules for Solana programs written in TypeScript\nglobs: programs/**/*.ts, tests/**/*.ts\nalwaysApply: true\n---\n\n${AGENT_RULES}`;
}

/** The MCP server configuration Claude Code (.mcp.json) and Cursor (.cursor/mcp.json) read. */
export const MCP_JSON = JSON.stringify({ mcpServers: { typehelm: { command: "npx", args: ["--no-install", "typehelm", "mcp"] } } }, null, 2) + "\n";
