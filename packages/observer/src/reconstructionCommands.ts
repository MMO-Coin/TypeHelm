import { parseArgs } from "node:util";
import { verifyDirectoryBundle, verifyArchiveBundle } from "@typehelm/history/reconstruction";
import { localBundleSource } from "./bundle.js";
import { isHash, reconstructionConfiguration, requireInput } from "./config.js";
import { compareFiles, report } from "./reports.js";
import { providers } from "./rpc.js";

const evidence = ["storage", "catalog", "config", "bundle", "state", "rpc", "min-sources", "expect-head"];
const run = [...evidence, "prefetch", "partitions", "max-batches"];
const commands: Record<string, string[]> = {
  "verify-manifest": ["catalog", "config", "manifest", "bundle"],
  "verify-bundle": ["catalog", "config", "bundle"],
  reconstruct: run,
  "resume-reconstruction": run,
  "reconstruction-status": ["storage", "state", "expect-head"],
  "export-receipt": [...evidence, "observer", "output"],
  audit: [...evidence, "receipt"],
  qualify: [...evidence, "receipt", "records"],
  "verify-receipt": [...evidence, "receipt"],
  compare: ["left", "right"],
};
export const isReconstructionCommand = (name: string) => Object.hasOwn(commands, name);
export const reconstructionHelp = `
Reconstruction
  verify-manifest       --config FILE (--manifest FILE | --bundle DIR)
  verify-bundle         --config FILE --bundle DIR
  reconstruct           --config FILE --bundle DIR --state FILE [run options]
  resume-reconstruction --config FILE --bundle DIR --state FILE [run options]
  reconstruction-status --state FILE [--expect-head ID]
  export-receipt        --config FILE --bundle DIR --state FILE --output FILE [--observer LABEL]
  verify-receipt        --config FILE --bundle DIR --state FILE --receipt FILE
  audit                 --config FILE --bundle DIR --state FILE --receipt FILE
  qualify               --config FILE --bundle DIR --state FILE --receipt FILE --records N
  compare               --left FILE --right FILE

Run options
  --storage v3          Sealed frame chunks and paged findings (default v2)
  --catalog directory   Read a sharded THCD catalog (default flat)
  --prefetch N          Reserve space for N batches and their RPC responses
  --partitions N        1 to 10000 (default 1, retained on resume)
  --max-batches N       Pause after N new import or verification batches
  --expect-head ID      Require a saved operation ID, or new for reconstruct
  --rpc GROUP=ENV_VAR   Repeat the same RPC flags for resume and receipt commands
  --min-sources N       Require 2 to 4 independent groups (default 2)
`;
function positive(value: string | undefined) {
  if (value === undefined) return;
  requireInput(/^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value)), "Expected a positive integer.");
  return Number(value);
}
export async function reconstructionCommand(args: string[], signal: AbortSignal) {
  const command = args[0]!;
  const allowed = commands[command]!;
  const options: Record<string, { type: "string"; multiple: boolean }> = Object.create(null);
  for (const name of allowed) options[name] = { type: "string", multiple: name === "rpc" };
  const parsed = parseArgs({ args: args.slice(1), tokens: true, options });
  const fields = new Map<string, string>();
  const rpc: string[] = [];
  for (const token of parsed.tokens) {
    requireInput(token.kind === "option" && allowed.includes(token.name) && token.value && !fields.has(token.name), "Invalid or duplicate option.");
    if (token.name === "rpc") rpc.push(token.value);
    else fields.set(token.name, token.value);
  }
  function required(name: string) {
    const value = fields.get(name);
    requireInput(value, "Supply --" + name + ".");
    return value;
  }
  if (command === "compare") return compareFiles(required("left"), required("right"));
  const layout = fields.get("storage"),
    kind = fields.get("catalog");
  requireInput(!layout || layout === "v2" || layout === "v3", "Expected v2 or v3 storage.");
  requireInput(!kind || kind === "flat" || kind === "directory", "Expected flat or directory catalog.");
  const storage = layout === "v3" ? (3 as const) : (2 as const),
    directory = kind === "directory";
  const head = fields.get("expect-head");
  requireInput(!head || (command === "reconstruct" ? head === "new" : isHash(head)), "Invalid reconstruction head.");
  if (command === "reconstruction-status") return (await import("./reconstruct.js")).reconstructionStatus(required("state"), head, storage);
  const manifest = fields.get("manifest"),
    bundle = fields.get("bundle");
  requireInput(!!manifest !== !!bundle, "Supply exactly one manifest file or bundle directory.");
  const config = await reconstructionConfiguration(required("config"), manifest);
  const { pins, snapshot } = config;
  if (snapshot) return report(command, { status: "verified", manifestDigest: pins.manifestDigest, expectedRecords: snapshot.expectedRecords });
  const source = await localBundleSource(bundle!);
  const { bundleCoverage, catalogFor, reconstruct, withScratch } = await import("./reconstruct.js");
  const verifySource = () =>
    directory
      ? withScratch((scratch) => verifyDirectoryBundle(source, pins, { ...config.budget, abortSignal: signal, scratch }))
      : verifyArchiveBundle(source, pins, { ...config.budget, abortSignal: signal });
  if (command === "verify-manifest") {
    const coverage = await bundleCoverage(source, config, signal, directory);
    return report(command, {
      status: "verified",
      manifestDigest: pins.manifestDigest,
      expectedRecords: coverage.status === "known" ? coverage.expectedRecords : null,
    });
  }
  if (command === "verify-bundle") {
    await catalogFor(source, config, directory);
    const verified = await verifySource();
    return report(command, {
      status: "verified",
      archiveIntegrity: verified.archiveIntegrity,
      rootHash: verified.root.hash,
      leafCount: verified.root.leafCount,
      catalogDigest: verified.catalogDigest,
      manifestDigest: pins.manifestDigest,
      partCount: verified.catalog.schemaVersion === 1 ? verified.catalog.parts.length : verified.catalog.partCount,
      byteLength: verified.byteLength,
      decodedByteLength: verified.decodedByteLength,
    });
  }
  const audit = command === "audit" || command === "qualify";
  if (command === "qualify") {
    const n = positive(required("records"));
    requireInput(n && BigInt(n) === pins.expectedRoot.leafCount, "Qualification count must match the trusted root.");
  }
  if (audit) {
    await catalogFor(source, config, directory);
    await verifySource();
  }
  const count = positive(fields.get("partitions")),
    maxBatches = positive(fields.get("max-batches")),
    minimum = fields.get("min-sources");
  requireInput(!count || count <= 10000, "Expected 1 to 10000 partitions.");
  requireInput(!minimum || (rpc.length && /^[234]$/.test(minimum)), "Use --min-sources 2, 3 or 4 with --rpc.");
  const observer = fields.get("observer") ?? "local";
  requireInput(/^[a-zA-Z0-9._-]{1,64}$/.test(observer), "Use a short observer label.");
  const prefetch = positive(fields.get("prefetch")) ?? 1;
  const { maxInFlightBytes, maxBatchBytes, maxConcurrency } = config.limits;
  requireInput(prefetch <= maxConcurrency, "Prefetch exceeds maxConcurrency.");
  const reservation = Math.floor(maxInFlightBytes / prefetch);
  const responseCap = prefetch === 1 ? maxInFlightBytes : Math.floor((reservation - maxBatchBytes) / Math.max(1, rpc.length));
  requireInput(responseCap >= 0 && (!rpc.length || responseCap > 0), "Increase maxInFlightBytes or reduce prefetch.");
  const input = {
    prefetch,
    command,
    state: required("state"),
    storage,
    directory,
    observer,
    ...(head ? { head } : {}),
    ...(count ? { count } : {}),
    ...(maxBatches ? { maxBatches } : {}),
    ...(command === "export-receipt" ? { output: required("output") } : {}),
    ...(audit || command === "verify-receipt" ? { receipt: required("receipt") } : {}),
  };
  return reconstruct(input, source, config, providers(rpc, config, signal, Number(minimum ?? 2), responseCap), signal);
}
