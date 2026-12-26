#!/usr/bin/env node
import { parseArgs } from "node:util";
import { createHelp, createOptions, createProject, createUsage, CreateUsageError } from "./dist/create.js";

const usage = "Usage: create-typehelm " + createUsage + "\n\n  " + createHelp;
try {
  const { values, positionals } = parseArgs({
    options: { ...createOptions, help: { type: "boolean", short: "h" } },
    allowPositionals: true,
  });
  if (values.help) console.log(usage);
  else {
    const { scaffold } = await import("@typehelm/cli/workspace");
    process.exitCode = await createProject(values, positionals, scaffold);
  }
} catch (error) {
  const invalid = error instanceof CreateUsageError || error.code?.startsWith("ERR_PARSE_ARGS");
  console.error("error: " + error.message + (invalid ? "\n\n" + usage : ""));
  process.exitCode = invalid ? 2 : 1;
}
