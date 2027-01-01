import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { HistoryError, type HistoricalReadOptions } from "@typehelm/history";
import type { ArchiveBundleSource } from "@typehelm/history/reconstruction";

function unsafe(): never {
  throw new HistoryError("INVALID_RECONSTRUCTION", "Expected a regular file inside the bundle directory");
}

function check(options?: HistoricalReadOptions) {
  if (options?.abortSignal?.aborted) throw new HistoryError("ABORTED", "Bundle read cancelled");
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

/** Resolve a local read-only bundle. The adapter generates every archive name from its ordinal. */
export async function localBundleSource(directory: string, chunkBytes = 65536): Promise<ArchiveBundleSource> {
  if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > 65536) throw new HistoryError("INVALID_LIMIT", "Invalid archive chunk size");
  const base = resolve(directory);
  if (!(await lstat(base)).isDirectory()) unsafe();
  const root = await realpath(base);
  const anchor = await lstat(root, { bigint: true });
  async function inspect(name: string) {
    const dir = await lstat(root, { bigint: true });
    if (!dir.isDirectory() || dir.dev !== anchor.dev || dir.ino !== anchor.ino) unsafe();
    const parts = name.split("/");
    if (parts.length === 2 && !(await lstat(join(root, parts[0]!))).isDirectory()) unsafe();
    const path = join(root, name);
    const info = await lstat(path, { bigint: true });
    if (!info.isFile() || relative(path, await realpath(path)) !== "") unsafe();
    return info;
  }
  async function checked(name: string) {
    const before = await inspect(name);
    const file = await open(join(root, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat({ bigint: true });
      const after = await inspect(name);
      if (!info.isFile() || [before, after].some((s) => s.dev !== info.dev || s.ino !== info.ino)) unsafe();
      return { file, size: info.size };
    } catch (error) {
      await file.close();
      throw error;
    }
  }
  return {
    seekable: true,
    async readFile(path, maxBytes) {
      if (typeof path !== "string" || !/^(?:catalog\.json|manifest\.json|indexes\/(?:index|[a-f0-9]{64})\.json)$/.test(path)) unsafe();
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new HistoryError("INVALID_LIMIT", "Invalid metadata limit");
      const entry = await checked(path).catch((error) => {
        if (missing(error)) return null;
        throw error;
      });
      if (!entry) return null;
      const { file, size } = entry;
      try {
        if (size > BigInt(maxBytes)) throw new HistoryError("LIMIT_EXCEEDED", "Bundle metadata exceeds the reader limit");
        const bytes = Buffer.alloc(Number(size));
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, null);
          if (!bytesRead) unsafe();
          offset += bytesRead;
        }
        if ((await file.stat({ bigint: true })).size !== size) unsafe();
        return bytes;
      } finally {
        await file.close();
      }
    },
    async *openPart(part, byteOffset, options) {
      check(options);
      if (
        !Number.isSafeInteger(part) ||
        part < 0 ||
        part >= Number.MAX_SAFE_INTEGER ||
        typeof byteOffset !== "bigint" ||
        byteOffset < 0n ||
        byteOffset > BigInt(Number.MAX_SAFE_INTEGER)
      )
        unsafe();
      const path = "archives/part-" + String(part + 1).padStart(6, "0") + ".thar";
      const { file, size } = await checked(path).catch((error) => {
        if (missing(error)) throw new HistoryError("MISSING_EVIDENCE", "Missing archive part", { field: path });
        throw error;
      });
      try {
        if (byteOffset > size || size > BigInt(Number.MAX_SAFE_INTEGER)) unsafe();
        let offset = Number(byteOffset);
        while (offset < Number(size)) {
          check(options);
          const bytes = Buffer.alloc(Math.min(chunkBytes, Number(size) - offset));
          const { bytesRead } = await file.read(bytes, 0, bytes.length, offset);
          if (!bytesRead) unsafe();
          offset += bytesRead;
          yield bytes.subarray(0, bytesRead);
        }
        if ((await file.stat({ bigint: true })).size !== size) unsafe();
      } finally {
        await file.close();
      }
    },
  };
}
