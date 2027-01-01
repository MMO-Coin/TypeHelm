import { createHash } from "node:crypto";
import { closeSync, createReadStream, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { visit } from "jsonc-parser";
import { validateReconstructionOptions, verifyManifestPin, computeManifestDigest, type ReconstructionOptions } from "@typehelm/history/reconstruction";
import {
  computeMerkleRoot,
  createVerificationPolicy,
  resolveExpectedCoverage,
  resolveVerificationLimits,
  validateManifest,
  type ArchiveOptions,
  type HistoricalScope,
  type MerkleRoot,
} from "@typehelm/history";

export class ObserverError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly exit = 2,
  ) {
    super(message);
  }
}
export function requireInput(ok: unknown, message: string): asserts ok {
  if (!ok) throw new ObserverError("INVALID_INPUT", message);
}
export function digest(input: string | Uint8Array) {
  return createHash("sha256").update(input).digest("hex");
}
export function isHash(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}
export function json(value: unknown) {
  return JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));
}

// Reject duplicate keys (including escapes) before JSON.parse discards them.
export function parse(bytes: Uint8Array, rpc = false): unknown {
  const invalid = (): never => {
    throw new ObserverError("INVALID_JSON", "Expected unambiguous UTF-8 JSON with at most 64 nesting levels.");
  };
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const stack: Set<string>[] = [];
    function enter() {
      if (stack.length >= 64) invalid();
      stack.push(new Set());
    }
    function leave() {
      stack.pop();
    }
    visit(
      text,
      {
        onObjectBegin: enter,
        onObjectEnd: leave,
        onArrayBegin: enter,
        onArrayEnd: leave,
        onObjectProperty(key) {
          const keys = stack.at(-1)!;
          if (keys.has(key)) invalid();
          keys.add(key);
        },
        onError: invalid,
      },
      { disallowComments: true },
    );
    return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value !== "number") return value;
      if (rpc && key !== "result" && key !== "parentSlot") return value;
      if (!context?.source || !/^(0|[1-9][0-9]{0,19})$/.test(context.source)) invalid();
      if (rpc) return BigInt(context!.source!);
      if (!Number.isSafeInteger(value)) invalid();
      return value;
    });
  } catch {
    return invalid();
  }
}

export function file(path: string, maxBytes: number) {
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    requireInput(stat.isFile() && stat.size <= maxBytes, "Invalid or oversized configuration or manifest.");
    const data = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < data.length) {
      const n = readSync(fd, data, used, data.length - used, null);
      if (!n) break;
      used += n;
    }
    requireInput(used === stat.size, "Input changed while reading.");
    return data.subarray(0, used);
  } finally {
    closeSync(fd);
  }
}
function object(value: unknown, keys: string[]): Record<string, unknown> {
  requireInput(
    value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key)),
    "Invalid or unexpected configuration fields.",
  );
  return value as Record<string, unknown>;
}
function count(value: unknown) {
  requireInput(typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) < 1n << 64n, "Expected an unsigned decimal u64 string.");
  return BigInt(value);
}

function settings(path: string, reconstruction: boolean) {
  const input = object(parse(file(path, 1 << 20)), [
    "schemaVersion",
    "scope",
    "root",
    "limits",
    "manifestSha256",
    "maxArchiveBytes",
    "maxArchiveRecords",
    "maxDecodedArchiveBytes",
    "maxExpansionRatio",
    "compression",
    ...(reconstruction ? ["manifestDigest", "catalogDigest", "reconstructionLimits"] : []),
  ]);
  requireInput(input.schemaVersion === 1, "Expected observer configuration version 1.");
  const policy = createVerificationPolicy(input.scope as HistoricalScope);
  const root = object(input.root, ["schemaVersion", "algorithm", "treeId", "contextHash", "hash", "leafCount"]);
  requireInput(
    root.schemaVersion === 1 && root.algorithm === "sha256" && typeof root.treeId === "string" && isHash(root.contextHash) && isHash(root.hash),
    "Invalid pinned THMR v1 root.",
  );
  const pinned: MerkleRoot = {
    schemaVersion: 1,
    algorithm: "sha256",
    treeId: root.treeId,
    contextHash: root.contextHash,
    hash: root.hash,
    leafCount: count(root.leafCount),
  };
  const limits = resolveVerificationLimits(input.limits as ArchiveOptions["limits"]);
  const { compression, maxExpansionRatio } = input;
  requireInput(compression === undefined || compression === "none" || compression === "prefix-rle", "Invalid compression setting.");
  requireInput(
    maxExpansionRatio === undefined ||
      (typeof maxExpansionRatio === "number" && Number.isInteger(maxExpansionRatio) && maxExpansionRatio >= 1 && maxExpansionRatio <= 64),
    "Invalid expansion ratio.",
  );
  const budget = {
    ...(maxExpansionRatio !== undefined ? { maxExpansionRatio } : {}),
    ...(input.maxArchiveBytes !== undefined ? { maxArchiveBytes: count(input.maxArchiveBytes) } : {}),
    ...(input.maxDecodedArchiveBytes !== undefined ? { maxDecodedArchiveBytes: count(input.maxDecodedArchiveBytes) } : {}),
    ...(input.maxArchiveRecords !== undefined ? { maxArchiveRecords: count(input.maxArchiveRecords) } : {}),
  };
  return { input, policy, pinned, limits, budget, compression } as const;
}

export async function reconstructionConfiguration(path: string, manifestPath?: string) {
  const { input, policy, pinned, limits, budget, compression } = settings(path, true);
  const { manifestSha256, catalogDigest } = input;
  let manifestDigest = input.manifestDigest;
  requireInput(manifestSha256 === undefined || isHash(manifestSha256), "Expected a manifest file SHA-256.");
  requireInput(catalogDigest === undefined || isHash(catalogDigest), "Expected a catalog digest.");
  let snapshot;
  if (manifestPath !== undefined) {
    requireInput(isHash(manifestSha256), "Supply a trusted manifestSha256.");
    snapshot = await verifyManifestPin(file(manifestPath, limits.maxInFlightBytes), manifestSha256, limits);
    const normalized = await computeManifestDigest(snapshot);
    requireInput(manifestDigest === undefined || manifestDigest === normalized, "Manifest digest differs from the trusted pin.");
    manifestDigest = normalized;
    const coverage = resolveExpectedCoverage(snapshot, () => true);
    await computeMerkleRoot([], { treeId: pinned.treeId, scope: policy.scope, coverage, limits });
  } else requireInput(isHash(catalogDigest) && isHash(manifestDigest), "Supply trusted catalogDigest and manifestDigest.");
  const pins = await validateReconstructionOptions({
    schemaVersion: 1,
    policy,
    expectedRoot: pinned,
    manifestDigest,
    catalogDigest: catalogDigest ?? null,
    verificationLimits: limits,
    limits: input.reconstructionLimits as ReconstructionOptions["limits"],
  });
  return { pins, policy, limits, budget, manifestSha256, compression, snapshot };
}
export type ReconstructionConfig = Awaited<ReturnType<typeof reconstructionConfiguration>>;

export async function configuration(path: string, manifestPath: string | undefined, abortSignal: AbortSignal) {
  const { input, policy, pinned, limits, budget, compression } = settings(path, false);
  requireInput((manifestPath !== undefined) === (input.manifestSha256 !== undefined), "Supply both --manifest and a trusted manifestSha256, or neither.");
  let coverage;
  if (manifestPath !== undefined) {
    const data = file(manifestPath, limits.maxInFlightBytes);
    requireInput(isHash(input.manifestSha256) && digest(data) === input.manifestSha256, "Manifest SHA-256 differs from the trusted pin.");
    const snapshot = validateManifest(parse(data), limits);
    coverage = resolveExpectedCoverage(snapshot, (candidate) => candidate === snapshot);
  }
  const options: ArchiveOptions = {
    treeId: pinned.treeId,
    scope: policy.scope,
    abortSignal,
    limits,
    ...budget,
    ...(coverage ? { coverage } : {}),
    ...(compression !== undefined ? { compression } : {}),
  };
  const context = await computeMerkleRoot([], options);
  requireInput(context.contextHash === pinned.contextHash, "Pinned context differs from the selected scope, tree or manifest.");
  const expected = coverage?.status === "known" ? coverage.expectedRecords : null;
  const coverageReport = {
    expectedRecords: expected,
    missingRecords: coverage?.missingRecords ?? null,
    status: expected === null ? "unknown" : expected !== pinned.leafCount || coverage?.missingRecords !== 0n ? "incomplete" : "complete",
  };
  return { policy, pinned, options, limits, coverageReport };
}
export type Configuration = Awaited<ReturnType<typeof configuration>>;

export async function* archiveFile(path: string, config: Configuration, offset?: bigint) {
  requireInput(lstatSync(path).isFile(), "Expected a regular archive file.");
  requireInput(offset === undefined || (offset >= 0n && offset <= BigInt(Number.MAX_SAFE_INTEGER)), "Archive offset is out of range.");
  const chunk = offset === undefined ? config.limits.maxInFlightBytes : Math.floor((config.limits.maxInFlightBytes - 2 * config.limits.maxRecordBytes) / 4);
  yield* createReadStream(path, { start: Number(offset ?? 0n), highWaterMark: Math.max(1, Math.min(65536, chunk)) });
}
