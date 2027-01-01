/// <reference types="node" />
import fs from "node:fs";
import { join, resolve } from "node:path";
import { HistoryError } from "../errors.js";
import { checkRequest, compareSlots, storeError, type CoverageSlots, type CoverageStore } from "../persistence.js";
import { sameBytes } from "../signatures.js";
import type { ReclaimableStore } from "../pageReclamation.js";

function regular(path: string) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) storeError("Expected a regular coverage checkpoint file");
  return stat !== undefined;
}

function read(path: string, maxBytes: number): Uint8Array | null {
  if (!regular(path)) return null;
  const fd = fs.openSync(path, "r");
  try {
    const { size } = fs.fstatSync(fd);
    if (size > maxBytes)
      throw new HistoryError("LIMIT_EXCEEDED", "Stored checkpoint exceeds byte limit", { field: "maxCheckpointBytes", actual: size, allowed: maxBytes });
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (offset < size) {
      const count = fs.readSync(fd, bytes, offset, size - offset, offset);
      if (!count) storeError("Checkpoint changed during read");
      offset += count;
    }
    if (fs.fstatSync(fd).size !== size) storeError("Checkpoint changed during read");
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

/** Single writer per dedicated local directory. No filesystem work at import time. */
export function createFilesystemCoverageStore(directory: string): CoverageStore {
  if (typeof directory !== "string" || !directory.length) storeError("Expected a checkpoint directory");
  const root = resolve(directory);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory()) storeError("Expected a local checkpoint directory");
  const path = (id: number, slot: number) => join(root, "coverage-" + id + "-" + slot + ".json");
  function load(id: number, maxBytes: number): CoverageSlots {
    checkRequest(id, maxBytes);
    return [read(path(id, 0), maxBytes), read(path(id, 1), maxBytes)];
  }
  return {
    load,
    commit(change) {
      const { partitionId, maxBytes, slot, bytes } = change;
      const result = compareSlots(load(partitionId, maxBytes), change);
      if (result !== "write") return result;
      const target = path(partitionId, slot);
      const temp = target + ".tmp";
      // A crashed writer may leave staging bytes. Only committed names load.
      if (regular(temp)) fs.unlinkSync(temp);
      const fd = fs.openSync(temp, "wx", 0o600);
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const staged = read(temp, maxBytes);
      if (!staged || !sameBytes(staged, bytes)) storeError("Staged checkpoint differs from the sealed bytes");
      fs.renameSync(temp, target);
      syncDirectory(root);
      return "committed";
    },
  };
}

function syncDirectory(directory: string) {
  // Node on Windows does not expose directory handles for fsync.
  if (process.platform === "win32") return;
  const fd = fs.openSync(directory, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeAtomic(directory: string, name: string, bytes: Uint8Array) {
  const target = join(directory, name),
    tmp = target + ".tmp";
  if (regular(tmp)) fs.unlinkSync(tmp);
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
  syncDirectory(directory);
}

function eachFile(directory: string, visit: (name: string) => void) {
  const dir = fs.opendirSync(directory);
  try {
    for (let item = dir.readSync(); item; item = dir.readSync()) {
      if (!item.isFile() || !/^[0-9a-f]{64}(\.tmp)?$/.test(item.name)) storeError("Unexpected file in dedicated page directory");
      visit(item.name);
    }
  } finally {
    dir.closeSync();
  }
}

const maintenance = new Set<string>();

/** Single writer per dedicated local layout, as for the v1 file adapter.
 * Stop all other processes using this directory before offline reclamation. */
export function createFilesystemPagedStore(directory: string): ReclaimableStore {
  if (typeof directory !== "string" || !directory.length) storeError("Expected a checkpoint directory");
  const root = resolve(directory, "paged-v2");
  const slots = createFilesystemCoverageStore(root);
  const pages = join(root, "pages"),
    marks = join(root, "marks");
  for (const path of [pages, marks]) {
    fs.mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(path).isDirectory()) storeError("Expected a private page directory");
  }
  syncDirectory(root);
  syncDirectory(resolve(directory));
  const key = fs.realpathSync(root);
  function writable() {
    if (maintenance.has(key)) storeError("Offline reclamation in progress");
  }
  function path(digest: string) {
    if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) storeError("Invalid page key");
    return join(pages, digest);
  }
  function maintenanceEpoch() {
    const saved = read(join(root, "epoch"), 32);
    if (!saved) return "0";
    const value = Buffer.from(saved).toString("ascii");
    if (!/^[1-9][0-9]*$/.test(value)) storeError("Invalid reclamation epoch");
    return value;
  }
  return Object.freeze({
    load: slots.load,
    commit(change) {
      writable();
      return slots.commit(change);
    },
    read(digest, size) {
      if (!Number.isSafeInteger(size) || size < 1 || size > 1048576) storeError("Invalid page size");
      return read(path(digest), size);
    },
    write(digest, bytes) {
      writable();
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 1048576) storeError("Invalid page bytes");
      const prior = read(path(digest), bytes.length);
      if (prior) {
        if (!sameBytes(prior, bytes)) storeError("Conflicting immutable page");
        return;
      }
      writeAtomic(pages, digest, bytes);
    },
    maintenanceEpoch,
    async collect(mark, partitionCount) {
      writable();
      maintenance.add(key);
      try {
        if (!Number.isInteger(partitionCount) || partitionCount < 1 || partitionCount > 10000) storeError("Invalid cleanup scope");
        const entries = fs.opendirSync(root);
        try {
          for (let item = entries.readSync(); item; item = entries.readSync()) {
            const head = /^coverage-(\d+)-[01]\.json$/.exec(item.name);
            if (head && Number(head[1]) >= partitionCount) storeError("Reclamation would omit a partition");
          }
        } finally {
          entries.closeSync();
        }
        // A new epoch invalidates staged work even if a previous sweep crashed.
        writeAtomic(root, "epoch", Buffer.from(String(BigInt(maintenanceEpoch()) + 1n)));
        eachFile(marks, (name) => fs.unlinkSync(join(marks, name)));
        await mark((digest) => {
          path(digest);
          const marker = join(marks, digest);
          if (!regular(marker)) fs.closeSync(fs.openSync(marker, "wx", 0o600));
        });
        let removed = 0;
        eachFile(pages, (name) => {
          if (regular(join(marks, name))) return;
          fs.unlinkSync(join(pages, name));
          removed++;
        });
        syncDirectory(pages);
        eachFile(marks, (name) => fs.unlinkSync(join(marks, name)));
        return removed;
      } finally {
        maintenance.delete(key);
      }
    },
  } satisfies ReclaimableStore);
}
