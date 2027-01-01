import { HistoryError } from "@typehelm/history";
import { closeSync, fsyncSync, openSync, writeFileSync, readFileSync, lstatSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { digest, isHash } from "./config.js";
import { syncDir } from "./storageLayout.js";
import { preflight } from "./storagePreflight.js";
export function damaged(): never {
  throw new HistoryError("STALE_CHECKPOINT", "Invalid sealed frame chunk");
}
export function pack(start: bigint, frames: readonly Uint8Array[], cap: number) {
  const header = 16 + 4 * (frames.length + 1),
    length = frames.reduce((s, f) => s + f.byteLength, header);
  if (!frames.length || start < 0n || start >= 1n << 64n || length > cap || length > 0xffffffff) damaged();
  const b = Buffer.alloc(length);
  b.write("THF3");
  b.writeBigUInt64LE(start, 4);
  b.writeUInt32LE(frames.length, 12);
  let offset = header;
  for (const [i, f] of frames.entries()) {
    if (!f.length) damaged();
    b.writeUInt32LE(offset, 16 + i * 4);
    b.set(f, offset);
    offset += f.length;
  }
  b.writeUInt32LE(offset, header - 4);
  return b;
}
export function unpack(b: Buffer, start: bigint, count: number) {
  const header = 20 + 4 * count;
  if (
    !Number.isSafeInteger(count) ||
    count < 1 ||
    b.length < header ||
    b.toString("latin1", 0, 4) !== "THF3" ||
    b.readBigUInt64LE(4) !== start ||
    b.readUInt32LE(12) !== count ||
    b.readUInt32LE(16) !== header
  )
    damaged();
  let prior = header;
  for (let i = 1; i <= count; i++) {
    const offset = b.readUInt32LE(16 + i * 4);
    if (offset <= prior || offset > b.length) damaged();
    prior = offset;
  }
  if (prior !== b.length) damaged();
  return (index: number, limit: number) => {
    if (!Number.isInteger(index) || index < 0 || index >= count) damaged();
    const from = b.readUInt32LE(16 + 4 * index),
      to = b.readUInt32LE(20 + 4 * index);
    if (to - from > limit) damaged();
    return Uint8Array.from(b.subarray(from, to));
  };
}
export function readChunk(root: string, pin: string, size: number, cap: number) {
  if (!isHash(pin) || !Number.isSafeInteger(size) || size < 1 || size > cap) damaged();
  const path = join(root, pin),
    s = lstatSync(path, { throwIfNoEntry: false });
  if (!s?.isFile() || s.size !== size) damaged();
  const b = readFileSync(path);
  if (digest(b) !== pin) damaged();
  return b;
}
export function seal(root: string, bytes: Buffer) {
  const pin = digest(bytes),
    file = join(root, pin),
    tmp = file + ".pending";
  if (lstatSync(file, { throwIfNoEntry: false })) {
    readChunk(root, pin, bytes.length, bytes.length);
    return pin;
  }
  preflight(root, BigInt(bytes.length));
  const old = lstatSync(tmp, { throwIfNoEntry: false });
  if (old) {
    if (!old.isFile()) damaged();
    unlinkSync(tmp);
  }
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (digest(readFileSync(tmp)) !== pin) damaged();
  renameSync(tmp, file);
  syncDir(root);
  return pin;
}
