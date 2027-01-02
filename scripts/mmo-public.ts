import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const sdkRoot = dirname(createRequire(import.meta.url).resolve("@typehelm/cli/package.json"));
export const appPackages = ["@solana/kit", "@solana-program/token", "litesvm"] as const;

// Translate only the reviewed imports in a disposable copy of the offline application.
// Leave version assertions, program instructions, account checks and the reference lane intact.
export function publicModule(file: string, source: string, addresses: Record<string, string>) {
  function once(pattern: RegExp, value: string) {
    assert.equal(source.split(pattern).length, 2, "Review SDK boundary in " + file);
    source = source.replace(pattern, () => value);
  }
  if (file === "link.mjs") {
    // The candidate already received the reference program identities from build().
    // The application linker only needs their addresses.
    once(
      /const \{ loadOrCreateKeypair \} = await import\(pathToFileURL\(resolve\(process\.env\.TYPEHELM_ROOT, 'dist\/keys\.js'\)\)\)/,
      "const linkedAddresses = " + JSON.stringify(addresses),
    );
    once(/keys\[name\] = loadOrCreateKeypair\('\.scratch\/' \+ name \+ '\/' \+ name \+ '-keypair\.json'\)\.address/, "keys[name] = linkedAddresses[name]");
  } else {
    if (["market.mjs", "lite.mjs", "pairs.mjs"].includes(file)) {
      once(/const root = process\.env\.TYPEHELM_ROOT\r?\n/, "");
      if (file !== "pairs.mjs") {
        once(/if \(!root\) throw Error\('Set TYPEHELM_ROOT [^']+'\)/, "import sdkMetadata from '@typehelm/cli/package.json' with { type: 'json' }");
        once(/(?:read|load)\(resolve\(root, 'package\.json'\)\)\.version/, "sdkMetadata.version");
        once(/await import\(pathToFileURL\(resolve\(root, 'dist\/testing\.js'\)\)\)/, "await import('@typehelm/cli/testing')");
      }
      once(/createRequire\(resolve\(root, 'package\.json'\)\)/, "createRequire(import.meta.url)");
    }
    if (file === "pairs.mjs")
      once(/await import\(pathToFileURL\(resolve\(root, 'dist\/liquidity-discovery\.js'\)\)\)/, "await import('@typehelm/cli/compute')");
    if (file === "fee-accounts.mjs" || file === "pairs.mjs")
      once(
        /await import\(pathToFileURL\(resolve\((?:root|process\.env\.TYPEHELM_ROOT), 'dist\/transfer-fees\.js'\)\)\)/,
        "await import('@typehelm/cli/compute')",
      );
    if (file === "landing.mjs")
      once(/await import\(\s*pathToFileURL\(resolve\(process\.env\.TYPEHELM_ROOT, 'dist\/compute\.js'\)\)\)/, "await import('@typehelm/cli/compute')");
    if (file === "shared-route.mjs" || file === "pair.mjs")
      once(/createRequire\(resolve\(process\.env\.TYPEHELM_ROOT, 'package\.json'\)\)/, "createRequire(import.meta.url)");
  }
  if (/TYPEHELM_ROOT|\bdist[\\/]|@typehelm\/cli\/(?:src|test|lib)\//.test(source)) throw Error("Private SDK access in " + file);
  return source;
}

export function linkPackage(directory: string, name: string, target: string) {
  const link = join(directory, "node_modules", name);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(realpathSync(target), link, "junction");
}

export function preparePublicApp(cwd: string, programs: ReadonlyMap<string, { idl: { address: string } }>) {
  linkPackage(cwd, "@typehelm/cli", sdkRoot);
  for (const name of appPackages) linkPackage(cwd, name, join(fileURLToPath(new URL("../", import.meta.url)), "node_modules", name));
  const addresses = Object.fromEntries([...programs].map(([name, p]) => [name, p.idl.address]));
  for (const file of ["link.mjs", "market.mjs", "lite.mjs", "landing.mjs", "pairs.mjs", "fee-accounts.mjs", "shared-route.mjs", "pair.mjs"]) {
    const path = join(cwd, "integration", file);
    writeFileSync(path, publicModule(file, readFileSync(path, "utf8"), addresses));
  }
}
