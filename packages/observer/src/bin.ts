#!/usr/bin/env node
import { parseArgs } from "node:util";
import { HistoryError, verifyHistoricalArchive } from "@typehelm/history";
import { archiveFile, configuration, isHash, json, ObserverError, requireInput } from "./config.js";
import { providers } from "./rpc.js";
import { isReconstructionCommand, reconstructionCommand, reconstructionHelp } from "./reconstructionCommands.js";

const help = `typehelm-observer

  verify-archive --config FILE --archive FILE [--manifest FILE]
  verify-history --config FILE --archive FILE --state FILE [scan options]
  resume         --config FILE --state FILE [scan options]
  status         --state FILE
  preflight      --records N [--directory DIR] [--profile MiB] [--bytes-per-record N]
  storage-inspect  --state FILE [--storage v3|v2]
  coverage-inspect --state FILE [--storage v3|v2]
${reconstructionHelp}
Scan options
  --manifest FILE       Requires manifestSha256 in the trusted config
  --rpc GROUP=ENV_VAR   Read finalized evidence from this endpoint (repeatable)
  --min-sources N       Require 2 to 4 independent groups (default 2)
  --max-batches N       Pause after N new durable batches
  --expect-head ID      Require an operation ID or "new" for an empty cursor

Offline by default. Supply a trusted root separately from the archive.
Exit codes  0 success, 1 failed, 2 usage/config, 3 blocked, 4 paused, 130 interrupted.
`;

function argumentsOf(args: string[]) {
  const [command, ...rest] = args;
  requireInput(command && ["verify-archive", "verify-history", "resume", "status"].includes(command), "Unknown command. Run typehelm-observer --help.");
  const parsed = parseArgs({
    args: rest,
    tokens: true,
    options: {
      config: { type: "string" },
      archive: { type: "string" },
      state: { type: "string" },
      manifest: { type: "string" },
      rpc: { type: "string", multiple: true },
      "min-sources": { type: "string" },
      "max-batches": { type: "string" },
      "expect-head": { type: "string" },
    },
  });
  const seen = new Set<string>();
  const allowed =
    command === "status"
      ? ["state"]
      : command === "verify-archive"
        ? ["config", "archive", "manifest"]
        : ["state", "config", "manifest", "rpc", "min-sources", "max-batches", "expect-head", ...(command === "verify-history" ? ["archive"] : [])];
  for (const token of parsed.tokens) {
    requireInput(
      token.kind === "option" && allowed.includes(token.name) && !!token.value && (!seen.has(token.name) || token.name === "rpc"),
      "Invalid or duplicate option.",
    );
    seen.add(token.name);
  }
  const { config, state, archive, manifest, rpc } = parsed.values;
  const minimum = parsed.values["min-sources"];
  requireInput(minimum === undefined || (rpc?.length && /^[234]$/.test(minimum)), "Use --min-sources 2, 3 or 4 with --rpc.");
  const head = parsed.values["expect-head"],
    max = parsed.values["max-batches"];
  requireInput(command === "status" || config, "Supply --config.");
  requireInput(command === "verify-archive" || state, "Supply --state.");
  requireInput(!command.startsWith("verify-") || archive, "Supply --archive.");
  requireInput(!head || head === "new" || isHash(head), "Expected a lowercase operation ID or new.");
  requireInput(!max || (/^[1-9][0-9]*$/.test(max) && Number.isSafeInteger(Number(max))), "Expected a positive --max-batches value.");
  return {
    command,
    config,
    manifest,
    rpc: rpc ?? [],
    minimum: minimum === undefined ? 2 : Number(minimum),
    state,
    archive,
    ...(head ? { expectedOperationId: head === "new" ? null : head } : {}),
    ...(max ? { maxBatches: Number(max) } : {}),
  };
}

async function main(args: string[], signal: AbortSignal) {
  if (!args.length || args[0] === "--help" || args[0] === "-h") {
    process.stdout.write(help);
    return 0;
  }
  if (["preflight", "storage-inspect", "coverage-inspect"].includes(args[0]!)) return (await import("./scaleCommands.js")).scaleCommand(args, signal);
  if (isReconstructionCommand(args[0]!)) return reconstructionCommand(args, signal);
  const input = argumentsOf(args);
  const { command, state, archive } = input;
  const report = (fields: object) => process.stdout.write(json({ schemaVersion: 1, command, ...fields }) + "\n");
  if (command === "status") {
    const { status } = await import("./state.js");
    report(status(state!));
    return 0;
  }
  const config = await configuration(input.config!, input.manifest, signal);
  if (command === "verify-archive") {
    const verified = await verifyHistoricalArchive(archiveFile(archive!, config), config.pinned, config.options);
    report({ ...verified, status: "verified", coverage: config.coverageReport });
    return 0;
  }
  const network = providers(input.rpc, config, signal, input.minimum);
  const { scan } = await import("./state.js");
  const result = await scan(
    {
      state: state!,
      ...(archive ? { archive } : {}),
      ...(input.maxBatches ? { maxBatches: input.maxBatches } : {}),
      ...(input.expectedOperationId !== undefined ? { expectedOperationId: input.expectedOperationId } : {}),
    },
    config,
    network,
    signal,
  );
  report(result);
  return result.status === "blocked" ? 3 : result.status === "paused" ? 4 : 0;
}

const controller = new AbortController();
const cancel = () => controller.abort();
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);
try {
  process.exitCode = await main(process.argv.slice(2), controller.signal);
} catch (error) {
  const invalid = error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS");
  const failure = controller.signal.aborted
    ? new ObserverError("ABORTED", "Observer interrupted. Resume the last committed batch.", 130)
    : invalid
      ? new ObserverError("USAGE", "Invalid arguments. Run typehelm-observer --help.")
      : error instanceof ObserverError
        ? error
        : error instanceof HistoryError
          ? new ObserverError(
              error.code,
              isReconstructionCommand(process.argv[2] ?? "") && error.code === "INVALID_LIMIT"
                ? "Check the configured reconstruction and verification limits."
                : error.message,
              1,
            )
          : new ObserverError("IO_ERROR", "Check input files, state storage and access permissions.", 1);
  process.stderr.write(json({ schemaVersion: 1, status: "error", code: failure.code, message: failure.message }) + "\n");
  process.exitCode = failure.exit;
} finally {
  process.removeListener("SIGINT", cancel);
  process.removeListener("SIGTERM", cancel);
}
