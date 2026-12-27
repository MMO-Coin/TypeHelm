// Shared by the CLI and the standalone npm initializer. Keep runtime imports Node-only.
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { TemplateName } from "./templates.js";
import type { scaffold } from "./workspace.js";

export const applications = {
  "token-launchpad": ["Token launchpad", "Buy whole SPL tokens at a fixed price with a supply cap.", "#bbfb87"],
  staking: ["Staking", "Lock a deposit for ten slots to collect a sponsored reward.", "#94ecd9"],
  "nft-marketplace": ["NFT marketplace", "Buy a one-of-one SPL token held in escrow.", "#ffc395"],
  amm: ["AMM", "Swap a classic SPL token for SOL in a constant-product pool.", "#93d7ff"],
  vesting: ["Vesting", "Claim a grant as it unlocks over twenty slots.", "#bcb1ff"],
  dao: ["DAO", "Vote on a grant in a three-member council.", "#fae180"],
  "payment-gateway": ["Payment gateway", "Settle an invoice once and inspect its on-chain receipt.", "#96edb8"],
  "gaming-rewards": ["Gaming rewards", "Spend game-issued XP on achievement badges.", "#ffabbf"],
} as const;
export type ApplicationName = keyof typeof applications;
export type StarterName = TemplateName | ApplicationName;
const starters = {
  counter: "Build a counter for each user",
  vault: "Deposit and withdraw SOL",
  escrow: "Make, take and refund an SPL token offer",
};
const templates = [...Object.keys(starters), ...Object.keys(applications)] as StarterName[];
export const starterChoices = templates.join("|");
export const createOptions = {
  name: { type: "string" },
  template: { type: "string" },
  yes: { type: "boolean", short: "y" },
  install: { type: "boolean" },
  "no-install": { type: "boolean" },
  "agent-files": { type: "boolean" },
  "no-agent-files": { type: "boolean" },
} as const;
export const createUsage = "[<dir>] [--template " + starterChoices + "] [--name <program>] [--yes] [--install|--no-install] [--agent-files|--no-agent-files]";
export const createHelp = [
  "Create a project in a new or empty directory and check the starter after npm install.",
  "Choose a starter, program name, agent files and dependency installation in the terminal.",
  "-y, --yes   Skip prompts. Defaults to my-app, counter, npm install and no agent files.",
  "--no-install   Write the project without installing packages or running checks.",
  "--agent-files   Include editor rules and the TypeHelm MCP configuration.",
].join("\n  ");

type Options = Record<string, string | boolean | undefined>;
export class CreateUsageError extends Error {}

function target(dir: string): string {
  if (!dir.trim() || /[\x00-\x1f\x7f]/.test(dir)) throw new CreateUsageError("Enter a valid project directory.");
  const root = path.resolve(dir);
  const entry = lstatSync(root, { throwIfNoEntry: false });
  if (entry && (!entry.isDirectory() || readdirSync(root).length)) {
    throw new CreateUsageError("Choose a new or empty directory. Existing files and symbolic links are left untouched.");
  }
  return root;
}

function defaultName(root: string) {
  const name = path
    .basename(root)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return /^[a-z]/.test(name) ? name : "p_" + (name || "program");
}

function program(value: string) {
  if (!/^[a-z][a-z0-9_]*$/.test(value)) throw new CreateUsageError("Use snake_case for the program name, starting with a letter.");
  return value;
}

function starter(value: string): StarterName {
  const match = templates.find((t) => t === value);
  if (!match) throw new CreateUsageError("Choose counter, vault or escrow, or an application: " + Object.keys(applications).join(", ") + ".");
  return match;
}

function choice(value: string): boolean {
  if (/^y(es)?$/i.test(value)) return true;
  if (/^n(o)?$/i.test(value)) return false;
  throw new CreateUsageError("Enter yes or no.");
}

export async function projectOptions(v: Options, args: string[], input = process.stdin, output = process.stdout) {
  if (args.length > 1) throw new CreateUsageError("Expected at most one project directory.");
  for (const key of ["install", "agent-files"]) {
    if (v[key] && v["no-" + key]) throw new CreateUsageError("Choose either --" + key + " or --no-" + key + ".");
  }
  const directory = args[0] !== undefined ? target(args[0]) : undefined;
  const template = v.template !== undefined ? starter(v.template as string) : undefined;
  const name = v.name !== undefined ? program(v.name as string) : undefined;
  if (!v.yes && !(input.isTTY && output.isTTY)) throw new CreateUsageError("Use --yes to create a project without a terminal.");

  const terminal = v.yes ? undefined : createInterface({ input, output, terminal: true });
  // Pause synchronously, before the async iterator yields. Otherwise Windows can start another
  // console read while we process the final answer, leaving the CLI waiting for an extra Enter.
  terminal?.on("line", () => terminal.pause());
  const lines = terminal?.[Symbol.asyncIterator]();
  terminal?.on("SIGINT", () => terminal.close());
  async function ask<T>(prompt: string, fallback: string, parse: (s: string) => T): Promise<T> {
    if (!lines) return parse(fallback);
    for (;;) {
      output.write(prompt + " [" + fallback + "] ");
      terminal?.resume();
      const answer = await lines.next();
      if (answer.done) throw new Error("Cancelled. No files were written.");
      try {
        return parse(answer.value.trim() || fallback);
      } catch (e) {
        if (!(e instanceof CreateUsageError)) throw e;
        output.write(e.message + "\n");
      }
    }
  }
  try {
    if (terminal) output.write("\nTypeHelm  /  New Solana project\nNode " + process.versions.node + "  /  " + process.platform + " " + process.arch + "\n\n");
    const root = directory ?? (await ask("Project directory", "my-app", target));
    if (terminal && !template) {
      output.write("\nWhat are you building?\n");
      templates.forEach((key, index) => {
        const description = key in starters ? starters[key as TemplateName] : applications[key as ApplicationName][1];
        output.write("  " + String(index + 1).padStart(2) + "  " + key.padEnd(19) + description + "\n");
      });
    }
    const selected = template ?? (await ask("Starter (number or name)", "counter", (s) => starter(templates[Number(s) - 1] ?? s.toLowerCase())));
    const id = name ?? (await ask("Program name", defaultName(root), program));
    const agentFiles = v["no-agent-files"] ? false : v["agent-files"] === true || (await ask("Include AI editor rules and MCP configuration?", "no", choice));
    const install = v["no-install"] ? false : v.install === true || (await ask("Install dependencies with npm and check the program?", "yes", choice));
    if (terminal && !(await ask("Create " + selected + " in " + root + "?", "yes", choice))) return null;
    return { root, template: selected, name: id, agentFiles, install };
  } finally {
    terminal?.close();
  }
}

function installDependencies(root: string) {
  // No shell interpolation. npm.cmd is a batch file, so invoke the npm CLI with Node on Windows.
  const args = ["install", "--include=dev", "--ignore-scripts", "--workspaces=false", "--no-fund", "--no-audit"];
  const npm = process.env.npm_execpath;
  const cli =
    npm && path.isAbsolute(npm) && path.basename(npm) === "npm-cli.js"
      ? npm
      : process.platform === "win32"
        ? path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")
        : undefined;
  const result = spawnSync(cli ? process.execPath : "npm", cli ? [cli, ...args] : args, { cwd: root, stdio: "inherit" });
  if (result.status !== 0) throw new Error("npm install failed. Your files are in " + root + ". Run npm install there to retry.");
  const check = spawnSync(process.execPath, [path.join(root, "node_modules/typehelm/dist/bin.js"), "check"], { cwd: root, stdio: "inherit" });
  if (check.status !== 0) throw new Error("The project was created. Run npx --no-install typehelm check in " + root + " to retry.");
}

export async function createProject(v: Options, args: string[], write: typeof scaffold) {
  const options = await projectOptions(v, args);
  if (!options) {
    console.log("Cancelled. No files were written.");
    return 0;
  }
  const { root, name, template, agentFiles, install } = options;
  write(target(root), name, template, { agentFiles });
  console.log("\nCreated " + template + " in " + root + "\n  programs/" + name + ".ts\n  tests/" + name + ".test.ts");
  if (install) {
    console.log("\nInstalling dependencies and checking the program...");
    installDependencies(root);
  }
  const relative = path.relative(process.cwd(), root);
  const canCopy = relative && /^[\w.][\w. /\\-]*$/.test(relative);
  console.log(canCopy ? '\nNext steps\n  cd "' + relative + '"' : "\nNext steps in " + root);
  if (!install) console.log("  npm install\n  npx --no-install typehelm check");
  console.log("  npx --no-install typehelm doctor --fix\n  npm test");
  if (Object.hasOwn(applications, template)) console.log("  npm run dev");
  console.log("\nThe first setup may download the compiler SDK." + (process.platform === "win32" ? " Use WSL2 for LiteSVM tests." : ""));
  return 0;
}
