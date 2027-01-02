// llms.txt and llms-full.txt (https://llmstxt.org): what an AI model needs to write TypeHelm, built from the docs.
//   node scripts/llms.ts          write them
//   node scripts/llms.ts --check  fail when they are out of date (the tests run this)
// The index links to the source files on GitHub. Both files ship with TypeHelm.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AGENT_RULES } from "../src/ai.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://github.com/MMO-Coin/TypeHelm/blob/main/docs";

/** The docs an agent reads, in order: [file, page name, what it holds]. */
const DOCS: [string, string, string][] = [
  ["docs/language.md", "language", "the language guide: an overview, its pages and where each construct is described"],
  ["docs/language-basics.md", "language-basics", "what a program is: instructions, account data, helpers, constants, files"],
  ["docs/language-types.md", "language-types", "integers, strings, enums, structs, options and lists, with their bytes and limits"],
  ["docs/language-statements.md", "language-statements", "which TypeScript is TypeHelm, functions and closures, and what is refused"],
  ["docs/language-accounts.md", "language-accounts", "account parameters, the checks they emit, constraints and account layouts"],
  ["docs/language-pdas.md", "language-pdas", "seeds, bumps, signing as a PDA, PDAs in the IDL"],
  ["docs/language-errors-events.md", "language-errors-events", "require, error codes, logs, events and return values"],
  ["docs/language-cpi.md", "language-cpi", "calling other programs: System, tokens, Metaplex, Stake, invoke, transfer hooks"],
  ["docs/language-chain.md", "language-chain", "sysvars, hashes, signatures, introspection, oracles and randomness"],
  ["docs/language-native.md", "language-native", "advanced: porting native programs (raw views, Borsh accounts, panics)"],
  ["docs/language-builtins.md", "language-builtins", "every name typehelm exports, one line each"],
  ["docs/glossary.md", "glossary", "the Solana and TypeHelm terms the guide uses, one paragraph each"],
  ["docs/errors.md", "errors", "the error codes a program fails with"],
  ["docs/test-your-program.md", "test-your-program", "tests with typehelm/testing in LiteSVM"],
  ["docs/migration.md", "migration", "moving an existing TypeSOL project to TypeHelm"],
  ["docs/cli.md", "cli", "the typehelm commands"],
  ["docs/applications.md", "applications", "full-stack starters and their local LiteSVM workflows"],
  ["docs/client.md", "client", "the typed client every build writes"],
  ["docs/proof-architecture.md", "proof-architecture", "the proof SDK, verifier ABI and local qualification"],
  ["docs/proof-planning.md", "proof-planning", "direct, sponsored and resumable claims on v0 and v1"],
  ["docs/execution-architecture.md", "execution-architecture", "the execution SDK and per-step approval"],
  ["docs/execution-compatibility.md", "execution-compatibility", "frozen packets and public API contracts"],
  ["docs/production-execution.md", "production-execution", "the execution contract and P2.14 compatibility checks"],
  ["docs/production-adoption.md", "production-adoption", "P3.16 package, storage and application integration contracts"],
  ["docs/adoption-invariants.md", "adoption-invariants", "ownership, approval and reconciliation rules for application adoption"],
  ["docs/execution-wallets.md", "execution-wallets", "wallet eligibility, transaction review and interrupted signing"],
  ["docs/protected-execution.md", "protected-execution", "protected relay delivery and application-owned pre-signed permits"],
  ["docs/execution-evidence.md", "execution-evidence", "historical coverage, proof reconstruction and application effects"],
  ["docs/execution-invariants.md", "execution-invariants", "approval, delivery, recovery and storage rules"],
  ["docs/execution-failure-matrix.md", "execution-failure-matrix", "recovery after interrupted writes, delivery failures and disputed evidence"],
  ["docs/execution-recovery.md", "execution-recovery", "reconciliation, retries and historical evidence"],
  ["docs/execution-storage.md", "execution-storage", "journal persistence, retention and redacted evidence"],
  ["docs/execution-fees.md", "execution-fees", "fee estimates, spending limits and rent refunds"],
  ["docs/execution-benchmarks.md", "execution-benchmarks", "local performance and failure qualification"],
  ["docs/production-benchmarks.md", "production-benchmarks", "matched validator packets, storage and contention measurements"],
  ["docs/adoption-benchmarks.md", "adoption-benchmarks", "measuring MMO recovery, browser restarts, transaction landing and bundles"],
  ["docs/adoption-security.md", "adoption-security", "checking authority, evidence, package contents and protected delivery"],
  ["docs/adoption-qualification.md", "adoption-qualification", "qualifying a local SDK archive and checking reproducible results"],
  ["docs/adoption-migration.md", "adoption-migration", "moving MMO operations to the installed SDK"],
  ["docs/adoption-troubleshooting.md", "adoption-troubleshooting", "diagnosing wallet, reservation, migration and package failures"],
  ["docs/execution-operations.md", "execution-operations", "journal health, rent and dispute handling"],
  ["docs/execution-security.md", "execution-security", "execution trust boundaries and local review"],
  ["docs/execution-migration.md", "execution-migration", "adopting durable transaction coordination"],
  ["docs/production-qualification.md", "production-qualification", "installed SDK, browser and release checks"],
  ["docs/authorization-approvals.md", "authorization-approvals", "reference multisignature approval records"],
  ["docs/ownership-migration.md", "ownership-migration", "reference ownership and authority migration"],
  ["docs/mmo-compatibility.md", "mmo-compatibility", "private integration replay methodology and limits"],
  ["docs/mmo-execution.md", "mmo-execution", "isolated MMO compiler and execution comparison"],
  ["docs/mmo-workloads.md", "mmo-workloads", "MMO transaction workloads, recovery and local qualification limits"],
  ["docs/mmo-public-sdk.md", "mmo-public-sdk", "running MMO Liquidity with the public SDK from a local archive"],
  ["docs/execution-data-migration.md", "execution-data-migration", "inspecting legacy receipts and protecting unresolved operations after restart"],
  ["docs/execution-wallet-keeper.md", "execution-wallet-keeper", "wallet review, keeper recovery and browser storage diagnostics"],
  ["docs/execution-economic-effects.md", "execution-economic-effects", "economic settlement and authenticated proof claims"],
  ["docs/mmo-adoption.md", "mmo-adoption", "rehearsing a local MMO journal migration and switching writers"],
  ["docs/mmo-rollback.md", "mmo-rollback", "recovering pending refunds after an interrupted migration"],
  ["docs/execution-landing.md", "execution-landing", "blockhash review, RPC failover and transaction landing"],
  ["docs/execution-bundles.md", "execution-bundles", "protected bundle approval, delivery and recovery"],
  ["docs/execution-lookup-tables.md", "execution-lookup-tables", "v0 lookup table review, signing and historical recovery"],
  ["docs/transaction-instruction-policy.md", "transaction-instruction-policy", "isolated transactions, reviewed budgets and protected delivery"],
  ["docs/execution-ownership.md", "execution-ownership", "sharing SQLite ownership and recovering multi-operation transactions across workers"],
  ["docs/proof-checkpoints.md", "proof-checkpoints", "authenticated checkpoint publication, reuse and cleanup"],
  ["docs/migrate-from-anchor.md", "migrate-from-anchor", "each Anchor construct and its TypeHelm form"],
  ["docs/troubleshooting.md", "troubleshooting", "common problems"],
  ["docs/mainnet.md", "mainnet", "deploying, verifying and publishing the IDL"],
  ["docs/security-model.md", "security-model", "what a compiled program checks for you and what is left to you"],
  ["docs/ai.md", "ai", "Codex, Claude Code and Cursor setup, diagnostics and MCP tools"],
  ["docs/stability.md", "stability", "what is stable, what is experimental, the road to 1.0"],
];

function quickStart(): string {
  const readme = readFileSync(path.join(ROOT, "README.md"), "utf8").replaceAll("\r\n", "\n");
  const start = readme.indexOf("## Quick start");
  const end = readme.indexOf("\n## ", start + 5);
  return readme.slice(start, end).trim();
}

export function llms(): { index: string; full: string } {
  const index = [
    "# TypeHelm",
    "",
    "> Write Solana programs in TypeScript. TypeHelm compiles a TypeScript subset to native SBF (no interpreter, no",
    "> generated Rust) and writes an Anchor-compatible IDL and a typed client for every program. Maintained by MMO.",
    "",
    'Integers are bigint (1n, u64), everything is imported from "typehelm", and there is no throw, async, class or float.',
    `The rules and the whole reference in one file: https://github.com/MMO-Coin/TypeHelm/blob/main/llms-full.txt`,
    "",
    "## Docs",
    "",
    ...DOCS.map(([, slug, what]) => `- [${slug}](${SITE}/${slug}.md): ${what}`),
    "",
    "## Tools",
    "",
    "- `node dist/bin.js init ../my-app` from a built checkout: a project with a program, a LiteSVM test, AGENTS.md / CLAUDE.md and the MCP server configured",
    "- `npx --no-install typehelm check --json`: errors with hints; `npx --no-install typehelm mcp`: check, IDL, docs and rules. Add `--project` to generate, compile and debug. Only enable `--allow-tests` in a trusted project.",
    "",
    "## Optional",
    "",
    `- [Case studies](${SITE}/case-study-marginfi.md): mainnet programs (Marginfi v2, Phoenix v1, SPL Stake Pool, Raydium AMM v4, CLMM, CP-Swap, Jito MEV, coral-xyz/multisig) ported and checked against their binaries`,
    "- [Percolator v12.20 and Meteora DBC 0.2.2](https://github.com/MMO-Coin/TypeHelm/tree/main/showcase/mainnet): two more ports checked against their mainnet binaries, each described in its own README (Meteora's under Meteora's Non-commercial Licence)",
    "",
  ].join("\n");
  const full = [
    "# TypeHelm: the rules and the reference",
    "",
    AGENT_RULES.trim(),
    "",
    quickStart(),
    "",
    ...DOCS.flatMap(([file]) => [`<!-- ${file} -->`, "", readFileSync(path.join(ROOT, file), "utf8").replaceAll("\r\n", "\n").trim(), ""]),
  ].join("\n");
  return { index, full };
}

const { index, full } = llms();
const targets: [string, string][] = [
  ["llms.txt", index],
  ["llms-full.txt", full],
];
if (process.argv.includes("--check")) {
  const stale = targets.filter(([f, text]) => {
    try {
      return readFileSync(path.join(ROOT, f), "utf8").replaceAll("\r\n", "\n") !== text;
    } catch {
      return true;
    }
  });
  if (stale.length) {
    console.error(`out of date: ${stale.map(([f]) => f).join(", ")}; run node scripts/llms.ts`);
    process.exit(1);
  }
} else for (const [f, text] of targets) writeFileSync(path.join(ROOT, f), text);
