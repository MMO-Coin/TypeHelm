import { lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { streamingProfiles } from "@typehelm/history/recovery";
import { requireInput } from "./config.js";
import { report } from "./reports.js";
import { preflight } from "./storagePreflight.js";
import { chunkDirectory } from "./storageLayout.js";

function measure(path: string, optional = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  if (!stat && optional) return 0n;
  requireInput(stat && stat.isFile(), "Expected a regular storage file.");
  return stat.size;
}
export async function scaleCommand(args: string[], signal: AbortSignal) {
  const [command, ...rest] = args;
  const estimating = command === "preflight";
  const names = estimating ? ["directory", "records", "profile", "bytes-per-record"] : ["state", "storage"];
  const parsed = parseArgs({ args: rest, tokens: true, options: Object.fromEntries(names.map((k) => [k, { type: "string" as const }])) });
  const seen = new Map<string, string>();
  for (const t of parsed.tokens) {
    requireInput(t.kind === "option" && names.includes(t.name) && t.value && !seen.has(t.name), "Invalid or duplicate scale option.");
    seen.set(t.name, t.value);
  }
  if (estimating) {
    const count = seen.get("records"),
      profile = seen.get("profile") ?? "256",
      size = seen.get("bytes-per-record") ?? "540",
      dir = seen.get("directory") ?? ".";
    requireInput(
      count && /^[1-9][0-9]{0,8}$/.test(count) && Number(count) <= 300000000 && /^[1-9][0-9]{0,8}$/.test(size) && Object.hasOwn(streamingProfiles, profile),
      "Invalid record count, size or RAM profile.",
    );
    requireInput(lstatSync(dir).isDirectory(), "Expected an existing directory.");
    const limits = streamingProfiles[Number(profile) as keyof typeof streamingProfiles];
    return report(command!, {
      status: "estimate",
      records: Number(count),
      bytesPerRecord: Number(size),
      profileMiB: Number(profile),
      limits,
      ...preflight(dir, BigInt(count) * BigInt(size), 1n << 30n),
    });
  }
  const path = seen.get("state"),
    mode = seen.get("storage") ?? "v3";
  requireInput(path && (mode === "v2" || mode === "v3"), "Supply state and a supported layout.");
  const { database } = await import("./state.js");
  const { checkpointState } = await import("./reconstructionState.js");
  const db = database(path, false, true, mode === "v3" ? 3 : 2);
  try {
    db.exec("BEGIN");
    const { report: saved } = checkpointState(db);
    if (command === "coverage-inspect")
      return report(command, {
        ...saved,
        layout: mode,
        unknown: saved.expectedRecords === null,
        blockedRecords: saved.retrievedRecords - saved.readyRecords - saved.disputedRecords,
        durableOrdinal: saved.importedRecords,
        representation: mode === "v3" ? "paged" : "inline",
      });
    const databaseBytes = measure(path),
      walBytes = measure(path + "-wal", true),
      sharedBytes = measure(path + "-shm", true);
    let chunkBytes = 0n,
      chunkFiles = 0,
      orphanFiles = 0;
    if (mode === "v3") {
      const root = chunkDirectory(path, false);
      const present = db.prepare("SELECT size FROM frame_chunks WHERE pin=?");
      const dir = opendirSync(root);
      try {
        for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
          if (signal.aborted) throw Error("interrupted");
          requireInput(entry.isFile() && /^[0-9a-f]{64}(\.pending)?$/.test(entry.name), "Unexpected chunk entry.");
          const size = measure(join(root, entry.name)),
            row = present.get(entry.name);
          if (!row) orphanFiles++;
          else requireInput(String(row.size) === String(size), "Chunk length mismatch.");
          chunkBytes += size;
          chunkFiles++;
        }
      } finally {
        dir.closeSync();
      }
      requireInput(db.prepare("SELECT count(*) AS n FROM frame_chunks").get()?.n === chunkFiles - orphanFiles, "Missing frame chunk.");
    }
    return report(command!, {
      layout: mode,
      status: "measured",
      databaseBytes,
      walBytes,
      sharedBytes,
      chunkBytes,
      chunkFiles,
      orphanFiles,
      totalFileBytes: databaseBytes + walBytes + sharedBytes + chunkBytes,
      durableOrdinal: saved.importedRecords,
    });
  } finally {
    db.close();
  }
}
