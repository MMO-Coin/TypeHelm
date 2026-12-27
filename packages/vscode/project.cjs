"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const ts = require("./dist/typescript.js");

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}
function programFile(root, file) {
  return (
    inside(root, file) &&
    file.endsWith(".ts") &&
    !file.endsWith(".d.ts") &&
    !path
      .relative(root, file)
      .split(path.sep)
      .some((part) => ["node_modules", ".git", "target", "dist"].includes(part))
  );
}
function read(file) {
  try {
    if (fs.statSync(file).size <= 2 * 1024 * 1024) return fs.readFileSync(file, "utf8");
  } catch {
    /* An import may still be getting typed. */
  }
}
function project(folder, file) {
  if (!programFile(folder, file)) return;
  for (let root = path.dirname(file); inside(folder, root); root = path.dirname(root)) {
    const configs = ["typehelm.json", "typesol.json"].map((name) => path.join(root, name)).filter((f) => fs.existsSync(f));
    if (configs.length > 1) throw Error("Keep only one typehelm.json or typesol.json in this folder.");
    if (configs.length) {
      const config = configs[0];
      const programs = JSON.parse(read(config) ?? "{}").programs;
      const entries = Array.from(new Set(Object.values(programs ?? {}).map((e) => path.resolve(root, typeof e === "string" ? e : e.path))));
      if (!entries.length || entries.some((e) => !programFile(root, e))) throw Error("Expected program paths inside the TypeHelm project.");
      return { root, folder, entries, legacy: config.endsWith("typesol.json") };
    }
    if (folder === root || root === path.dirname(root)) break;
  }
}

// Look up local package aliases only. Do not use a shell, global executable or package installer.
function resolveCli(p, preferred) {
  const aliases = ["typehelm", "typesol", "@typehelm/cli", "@typesol/cli"];
  const first = preferred || (p.legacy ? "typesol" : "typehelm");
  for (let dir = p.root; inside(p.folder, dir); dir = path.dirname(dir)) {
    for (const alias of new Set([first, ...aliases])) {
      if (!aliases.includes(alias)) continue;
      const base = path.join(dir, "node_modules", alias);
      const meta = read(path.join(base, "package.json"));
      if (!meta) continue;
      const { name, version } = JSON.parse(meta);
      if (!aliases.includes(name)) continue;
      const cli = ["bin.js", "cli.js"].map((f) => path.join(base, "dist", f)).find((f) => fs.existsSync(f));
      if (!cli) continue;
      const [major, minor] = String(version).split(".").map(Number);
      const debug = name === "@typehelm/cli" && (major > 0 || minor >= 57);
      const noSetup = name === "@typehelm/cli" && (major > 0 || minor >= 56);
      return { cli, version, debug, noSetup, alias, types: path.join(base, "lib", "typesol.d.ts") };
    }
    if (dir === p.folder || dir === path.dirname(dir)) break;
  }
  throw Error("Install the project's TypeHelm dependencies to enable compiler checks.");
}

// Only send reachable source buffers to the compiler. Resolve relative TS imports
// against unsaved editor text first, including files that have not been saved yet.
function graph(p, buffers) {
  const deps = new Map();
  function visit(file, seen) {
    if (!programFile(p.root, file) || seen.has(file)) return;
    seen.add(file);
    if (!deps.has(file)) {
      const text = buffers.get(file) ?? read(file);
      const children = [];
      if (text !== undefined) {
        for (const { fileName } of ts.preProcessFile(text, true, false).importedFiles) {
          if (!/^\.\.?\//.test(fileName)) continue;
          const base = path.resolve(path.dirname(file), fileName.replace(/\.js$/, ".ts"));
          const candidates = base.endsWith(".ts") ? [base] : [base + ".ts", path.join(base, "index.ts")];
          for (const child of candidates)
            if (programFile(p.root, child) && (buffers.has(child) || fs.existsSync(child))) {
              children.push(child);
              break;
            }
        }
      }
      deps.set(file, children);
    }
    for (const child of deps.get(file)) visit(child, seen);
  }
  return p.entries.map((entry) => {
    const files = new Set();
    visit(entry, files);
    return { entry, files };
  });
}

function check(root, sdk, entry, buffers, signal) {
  return new Promise((resolve, reject) => {
    const args = [sdk.cli, "check", entry, "--json", "--files"];
    if (sdk.debug) args.push("--debug");
    const child = execFile(
      process.execPath,
      args,
      {
        cwd: root,
        timeout: 30000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        signal,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      },
      (err, stdout) => {
        if (signal.aborted) return reject(signal.reason);
        try {
          if (!err || err.code === 1) {
            const result = JSON.parse(stdout);
            if (Array.isArray(result.diagnostics) && typeof result.ok === "boolean") return resolve(result.diagnostics);
          }
        } catch {
          /* Never surface raw subprocess output in an editor notification. */
        }
        reject(Error("TypeHelm check failed. Run the project's CLI with check --json to inspect it."));
      },
    );
    child.stdin?.on("error", () => {}); // The process may have already exited or been cancelled.
    child.stdin?.end(JSON.stringify({ files: Object.fromEntries(buffers) }));
  });
}

module.exports = { project, resolveCli, programFile, graph, check, read };
