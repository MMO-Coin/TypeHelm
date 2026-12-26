/** CLI-only SDK setup. No shell installer, wallet operations or writes to an Agave installation. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import {
  findToolchain,
  managedSdk,
  sdkOverride,
  TESTED_TOOLCHAIN,
  managedToolchain,
  toolchainInfo,
  ToolchainMissing,
  V3_TOOLCHAIN,
  type Sbpf,
} from "../compiler/toolchain.js";
import { setting } from "../environment.js";
import { dockerStatus } from "./docker.js";

// Official Anza release assets. The C headers and linker script are shared by all hosts.
const agave = {
  repo: "agave",
  tag: "v3.1.10",
  file: "solana-release-x86_64-unknown-linux-gnu.tar.bz2",
  sha256: "a7205ff29bcf0f7199740225ecae2b85a28ea9668892d5ec21bd9749882984a1",
};
const hashes: Record<string, Record<string, string>> = {
  "v1.52": {
    "linux-x86_64": "8b3861e93daf085ec12b65c4fac374d9bec4587a3de16871da6b08ab0c1d907e",
    "linux-aarch64": "b1f85b2ec47ef6d50f6683e3514bf46a95269503155178cdfb48bd694b331f98",
    "osx-x86_64": "1dd4f2b1f7b5316c2f1898f37c75ed495edaa083333349153fe955e5683791d1",
    "osx-aarch64": "1727dfb31e833ce777d01e70cb4b3cebd26b376bf09d80527f02457d4cf6fd00",
    "windows-x86_64": "81f4d06f705cbb6dbd827d85d555be11baca79c2b439e4c26056c867c5a8fc2b",
  },
  "v1.56": {
    "linux-x86_64": "afdad6e0672942b00d69fc51ebde0d182c9b9ed21e078357fcedb50f921dae2d",
    "linux-aarch64": "0d24e2c313560d1cf52f18976755d583bb8e276f6d47292aca5b314aae1808b7",
    "osx-x86_64": "817ed8b0ea63b92a2ae52ab91bdde3d1b2bbd3a28ba8ce3df7b57588794192f0",
    "osx-aarch64": "57cc5b6e7690cdff66fe9aae8f54a2bc2283fa766c207ddfb2cde1c2dd415eeb",
    "windows-x86_64": "4d395bfda876c8d987e3b98da05cfa6e530f5f16d78721ca0b4193e094814a41",
  },
};

export class SetupUnavailable extends Error {}

export function sdkAssets(sbpf: Sbpf, host: { platform: string; arch: string } = process) {
  const os = host.platform === "darwin" ? "osx" : host.platform === "win32" ? "windows" : host.platform;
  const key = os + "-" + (host.arch === "x64" ? "x86_64" : host.arch === "arm64" ? "aarch64" : host.arch);
  const tag = (sbpf === "v3" ? V3_TOOLCHAIN : TESTED_TOOLCHAIN).platformTools;
  const sha256 = hashes[tag]?.[key];
  if (!sha256) throw new SetupUnavailable("No pinned TypeHelm SDK for " + key);
  const tools = { repo: "platform-tools", tag, file: "platform-tools-" + key + ".tar.bz2", sha256 };
  // Windows ships the host executables without the target C libraries. Only take SBPF files from the matching Linux release.
  const sysroot = host.platform === "win32" ? { ...tools, file: "platform-tools-linux-x86_64.tar.bz2", sha256: hashes[tag]["linux-x86_64"] } : undefined;
  return [agave, tools, sysroot] as const;
}

async function download(asset: typeof agave) {
  let url = new URL("https://github.com/anza-xyz/" + asset.repo + "/releases/download/" + asset.tag + "/" + asset.file);
  const signal = AbortSignal.timeout(15 * 60_000);
  for (let i = 0; i < 4; i++) {
    const response = await fetch(url, { signal, redirect: "manual" }).catch(() => {
      throw new SetupUnavailable("Cannot reach GitHub for " + asset.file);
    });
    if (response.status === 200 && response.body) return response.body;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location || ![301, 302, 303, 307, 308].includes(response.status))
      throw new SetupUnavailable("GitHub returned HTTP " + response.status + " for " + asset.file);
    url = new URL(location, url);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !["github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"].includes(url.hostname)
    )
      throw new Error("Unexpected SDK download redirect.");
  }
  throw new Error("Too many SDK download redirects.");
}

async function acquire(asset: typeof agave, dir: string) {
  const offline = setting("SDK_ARCHIVES");
  const source = offline ? createReadStream(path.join(offline, asset.tag, asset.file)) : await download(asset);
  const dest = path.join(dir, asset.file);
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(
    source,
    async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > 640 * 1024 * 1024) throw new Error("SDK download exceeds the size limit.");
        hash.update(chunk);
        yield chunk;
      }
    },
    createWriteStream(dest, { flags: "wx", mode: 0o600 }),
  );
  if (hash.digest("hex") !== asset.sha256) throw new Error("SHA-256 mismatch for " + asset.file + ". Setup stopped before extraction.");
}

function extract(file: string, dir: string, members: string[]) {
  const env = { ...process.env };
  for (const key of ["TAR_OPTIONS", "BZIP2", "BZIP", "TAPE"]) delete env[key];
  const result = spawnSync("tar", ["-xjf", file, "-C", dir, "--no-same-owner", ...members], { env, timeout: 600_000, encoding: "utf8" });
  if (result.status !== 0) throw new SetupUnavailable("Cannot extract " + path.basename(file) + ". Check disk space and tar support for bzip2.");
}

/** Install only the compiler SDK. The staging tree is private and on the same volume as the final directory. */
export async function installSdk(sbpf: Sbpf, log: (s: string) => void = console.error): Promise<string> {
  try {
    return findToolchain(sbpf).sdk;
  } catch (error) {
    if (!(error instanceof ToolchainMissing) || sdkOverride(sbpf)) throw error;
  }
  const [headers, tools, sysroot] = sdkAssets(sbpf);
  if (spawnSync("tar", ["--version"], { timeout: 5000, stdio: "ignore" }).status !== 0) throw new SetupUnavailable("SDK setup needs tar with bzip2 support.");
  const sdk = managedSdk(sbpf);
  const parent = path.dirname(sdk);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temp = mkdtempSync(path.join(parent, ".install-"));
  try {
    const stage = path.join(temp, "sbf");
    const deps = path.join(stage, "dependencies");
    const platform = path.join(deps, "platform-tools");
    mkdirSync(platform, { recursive: true });
    for (const asset of [headers, tools, sysroot]) {
      if (!asset) continue;
      log("  " + (setting("SDK_ARCHIVES") ? "Checking " : "Downloading ") + asset.file + " (" + asset.tag + ")");
      await acquire(asset, temp);
    }
    log("  SHA-256 verified. Extracting the compiler SDK...");
    extract(path.join(temp, headers.file), stage, ["--strip-components=4", "solana-release/bin/platform-tools-sdk/sbf/c"]);
    const targets = sbpf === "v3" ? ["sbpfv3"] : ["sbpf", "sbpfv1", "sbpfv2"];
    extract(path.join(temp, tools.file), platform, ["./llvm", ...(sbpf === "v3" ? [] : targets.map((t) => "./rust/lib/rustlib/" + t + "-solana-solana"))]);
    if (sysroot)
      extract(
        path.join(temp, sysroot.file),
        platform,
        targets.flatMap((t) => ["./llvm/" + t + "/include", "./llvm/lib/" + t]),
      );
    writeFileSync(path.join(deps, "platform-tools-" + tools.tag + ".md"), "");
    const tc = managedToolchain(stage, sbpf);
    if (!toolchainInfo(tc).tested) throw new Error("Unexpected compiler revision in " + tools.file);
    writeFileSync(path.join(stage, ".ready"), tools.sha256 + "\n");
    if (existsSync(sdk)) {
      const marker = path.join(sdk, ".ready");
      if (!lstatSync(sdk).isDirectory() || !existsSync(marker) || readFileSync(marker, "utf8").trim() !== tools.sha256)
        throw new Error("Refusing to replace an unrecognized SDK directory at " + sdk);
      try {
        return managedToolchain(sdk, sbpf).sdk;
      } catch (error) {
        if (!(error instanceof ToolchainMissing)) throw error;
        const backup = mkdtempSync(path.join(parent, ".incomplete-"));
        renameSync(sdk, path.join(backup, "sbf"));
        log("  Kept the incomplete SDK in " + backup);
      }
    }
    try {
      renameSync(stage, sdk);
    } catch (error) {
      // A parallel install may have finished while this process was downloading.
      if (!existsSync(path.join(sdk, ".ready"))) throw error;
    }
    return findToolchain(sbpf).sdk;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Only automatically mount sources on a local Docker daemon. Explicit --docker retains its existing behavior. */
function localDocker() {
  if (process.env.DOCKER_HOST && !/^(unix|npipe):\/\/\//.test(process.env.DOCKER_HOST)) return false;
  const context = spawnSync("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { encoding: "utf8", timeout: 10_000 });
  return context.status === 0 && /^(unix|npipe):\/\/\//.test(context.stdout.trim()) && dockerStatus().ok;
}

export async function recoverBuild(error: unknown, sbpf: Sbpf, allowDocker: boolean): Promise<"native" | "docker"> {
  if (!(error instanceof ToolchainMissing) || sdkOverride(sbpf)) throw error;
  try {
    await installSdk(sbpf);
    return "native";
  } catch (failure) {
    if (!(failure instanceof SetupUnavailable) || !allowDocker || setting("SDK_ARCHIVES") || !localDocker()) throw failure;
    console.error("  " + failure.message + " Using the local TypeHelm Docker compiler.");
    return "docker";
  }
}
