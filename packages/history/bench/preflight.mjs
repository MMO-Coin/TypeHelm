import { statfsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { HistoryError } from "../dist/errors.js";
import { assertCount } from "../dist/limits.js";
import { reconstructionFields } from "../dist/reconstructionTypes.js";
import { resolveScaleLimits } from "../dist/scaleLimits.js";
import { startMetrics } from "./metrics.mjs";
import { workload } from "./workloads.mjs";

function diskAvailable(directory) {
  if (!statSync(directory).isDirectory()) throw new Error("Expected an existing output directory");
  const { bavail, bsize } = statfsSync(directory, { bigint: true });
  if (bavail < 0n || bsize <= 0n) throw new Error("Disk capacity unavailable");
  return bavail * bsize;
}

// Include every retained copy, index and finding in bytesPerRecord. Fixed storage
// and peak concurrent temporary files are separate. Never discount missing records.
export function estimateStorage(input, storage, reserveBytes) {
  const { positions } = workload(input);
  const { bytesPerRecord, fixedBytes, temporaryBytes } = reconstructionFields(storage, ["bytesPerRecord", "fixedBytes", "temporaryBytes"], "storage");
  for (const [field, value] of Object.entries({ bytesPerRecord, fixedBytes, temporaryBytes, reserveBytes })) assertCount(field, value);
  if (bytesPerRecord < 1 || reserveBytes < 1) throw new HistoryError("INVALID_LIMIT", "Storage and reserve must be positive");
  const records = BigInt(positions) * BigInt(bytesPerRecord);
  const peak = records + BigInt(fixedBytes) + BigInt(temporaryBytes);
  return Object.freeze({ recordBytes: records, peakDiskBytes: peak, requiredFreeBytes: peak + BigInt(reserveBytes) });
}

export function assertDiskSpace(required, available) {
  assertCount("requiredFreeBytes", required);
  assertCount("availableBytes", available);
  if (required > available)
    throw new HistoryError("LIMIT_EXCEEDED", "Insufficient disk space including reserve", {
      field: "requiredFreeBytes",
      actual: required,
      availableBytes: BigInt(available),
    });
}

// Read-only gate. The caller must recheck before each stage as free space can change.
export function preflight({ directory, input, profileMiB, storage, overrides = {} }) {
  const profile = resolveScaleLimits(profileMiB, overrides);
  const scenario = workload(input);
  const estimated = estimateStorage(scenario, storage, profile.limits.diskReserveBytes);
  const meter = startMetrics(profile.maxRssBytes);
  const outputDirectory = resolve(directory);
  const availableBytes = diskAvailable(outputDirectory);
  assertDiskSpace(estimated.requiredFreeBytes, availableBytes);
  return {
    schemaVersion: 1,
    kind: "storage-preflight",
    environment: meter.environment,
    workload: scenario,
    profile,
    outputDirectory,
    assumptions: { bytesPerRecord: storage.bytesPerRecord, fixedBytes: storage.fixedBytes, temporaryBytes: storage.temporaryBytes },
    estimated,
    measured: { availableBytes, ...meter.finish() },
  };
}

function main() {
  const { values } = parseArgs({
    options: {
      directory: { type: "string" },
      positions: { type: "string" },
      profile: { type: "string" },
      partitions: { type: "string", default: "1" },
      pattern: { type: "string", default: "scattered" },
      percent: { type: "string", default: "0" },
      seed: { type: "string" },
      "bytes-per-record": { type: "string" },
      "fixed-bytes": { type: "string" },
      "temporary-bytes": { type: "string" },
      "reserve-bytes": { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(
      "pnpm history:bench:preflight --directory <existing directory> --positions <count> --profile <MiB> --bytes-per-record <all retained copies and indexes> --fixed-bytes <bytes> --temporary-bytes <peak disk bytes> [--reserve-bytes <bytes>] [--partitions <count>] [--pattern <name>] [--percent <missing>] [--seed <uint32>]",
    );
    return;
  }
  function number(key) {
    const text = values[key];
    if (typeof text !== "string" || !/^(0|[1-9][0-9]*)$/.test(text) || !Number.isSafeInteger(Number(text)))
      throw new Error("Expected an unsigned safe integer for --" + key);
    return Number(text);
  }
  if (!values.directory) throw new Error("Expected --directory");
  const report = preflight({
    directory: values.directory,
    profileMiB: number("profile"),
    input: {
      positions: number("positions"),
      partitions: number("partitions"),
      pattern: values.pattern,
      percent: number("percent"),
      seed: values.seed === undefined ? undefined : number("seed"),
    },
    storage: { bytesPerRecord: number("bytes-per-record"), fixedBytes: number("fixed-bytes"), temporaryBytes: number("temporary-bytes") },
    overrides: values["reserve-bytes"] === undefined ? {} : { diskReserveBytes: number("reserve-bytes") },
  });
  console.log(json(report));
}

function json(value) {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    main();
  } catch (error) {
    console.error(json({ code: error.code ?? "INVALID_ARGUMENT", message: error.message, details: error.details }));
    process.exitCode = 1;
  }
}
