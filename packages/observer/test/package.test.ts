import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it, expect } from "vitest";

const root = new URL("../", import.meta.url);
const read = (path: string) => JSON.parse(readFileSync(new URL(path, root), "utf8"));

it("ships a separate CLI without adding the observer to the SDK or history package", () => {
  const app = read("package.json");
  expect(app.bin).toEqual({ "typehelm-observer": "dist/bin.js" });
  expect(Object.keys(app.dependencies).sort()).toEqual(["@typehelm/history", "jsonc-parser"]);
  for (const pkg of [read("../../package.json"), read("../history/package.json")]) {
    for (const group of ["dependencies", "optionalDependencies", "peerDependencies"]) expect(pkg[group]?.[app.name]).toBeUndefined();
  }
  const [pack] = JSON.parse(execSync("npm pack --dry-run --json --offline --ignore-scripts", { cwd: root, encoding: "utf8" }));
  expect(pack.files.map((file: { path: string }) => file.path).sort()).toEqual([
    "README.md",
    "dist/bin.js",
    "dist/bundle.js",
    "dist/config.js",
    "dist/frameChunks.js",
    "dist/frameStore.js",
    "dist/reconstruct.js",
    "dist/reconstructionCommands.js",
    "dist/reconstructionState.js",
    "dist/reports.js",
    "dist/rpc.js",
    "dist/scaleCommands.js",
    "dist/state.js",
    "dist/storageLayout.js",
    "dist/storagePreflight.js",
    "package.json",
  ]);
  expect(readFileSync(new URL("dist/bin.js", root), "utf8").startsWith("#!/usr/bin/env node")).toBe(true);
});

it("verifies both history golden fixtures with the documented independent pin", () => {
  const dir = mkdtempSync(join(tmpdir(), "observer-golden-"));
  try {
    for (const image of [read("../history/test/fixtures/archive-v1.json")[1], read("../history/test/fixtures/archive-prefix-rle-v1.json")]) {
      const archive = join(dir, "record.thar");
      writeFileSync(archive, Buffer.from(image.hex, "hex"));
      const output = execFileSync(
        process.execPath,
        [fileURLToPath(new URL("dist/bin.js", root)), "verify-archive", "--archive", archive, "--config", fileURLToPath(new URL("examples/golden.json", root))],
        { cwd: dir, encoding: "utf8" },
      );
      expect(JSON.parse(output)).toMatchObject({ status: "verified", archiveIntegrity: "matched", root: { leafCount: "1" } });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
