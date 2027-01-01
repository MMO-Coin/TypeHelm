import { resolve } from "node:path";
import { lstatSync, mkdirSync, openSync, closeSync, fsyncSync } from "node:fs";
import { requireInput } from "./config.js";
export function syncDir(dir: string) {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function chunkDirectory(state: string, create: boolean) {
  const root = resolve(state + ".chunks");
  if (create) {
    mkdirSync(root, { mode: 0o700 });
    syncDir(resolve(root, ".."));
  }
  requireInput(lstatSync(root).isDirectory(), "Expected private v3 chunk directory.");
  return root;
}
