import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findToolchain, managedSdk, TESTED_TOOLCHAIN, ToolchainMissing, V3_TOOLCHAIN } from "../../src/compiler/toolchain.js";
import { installSdk, recoverBuild, sdkAssets, SetupUnavailable } from "../../src/tools/setup.js";

const root = fileURLToPath(new URL("../..", import.meta.url));
let home: string;
const run = (args: string[]) => spawnSync(process.execPath, [path.join(root, "dist/bin.js"), ...args], { cwd: home, encoding: "utf8", timeout: 30000 });
const missing = new ToolchainMissing("agave", "missing SDK", "install");
const write = (name: string, text = "") => {
  mkdirSync(path.dirname(name), { recursive: true });
  writeFileSync(name, text, { mode: 0o755 });
};

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), "typehelm-setup-"));
  for (const variable of ["SBF_SDK", "V3_LLVM", "SETUP", "SDK_ARCHIVES"]) {
    vi.stubEnv("TYPEHELM_" + variable, undefined);
    vi.stubEnv("TYPESOL_" + variable, undefined);
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv(
    "PATH",
    [home, path.dirname(process.execPath), process.platform === "win32" ? path.join(process.env.SystemRoot!, "System32") : "/usr/bin"].join(path.delimiter),
  );
  vi.stubEnv("DOCKER_HOST", undefined);
  vi.stubEnv("TYPEHELM_SDK_ARCHIVES", path.join(home, "archives"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("compiler setup", () => {
  it("pins the same Linux downloads as the native Docker image", () => {
    const recipe = readFileSync(path.join(root, "docker/Dockerfile"), "utf8");
    for (const target of ["v0", "v1", "v2", "v3"] as const) {
      const [sdk, tools] = sdkAssets(target, { platform: "linux", arch: "x64" });
      expect(sdk.tag).toBe("v" + TESTED_TOOLCHAIN.agave);
      expect(tools.tag).toBe(target === "v3" ? V3_TOOLCHAIN.platformTools : TESTED_TOOLCHAIN.platformTools);
      for (const asset of [sdk, tools]) {
        expect(recipe).toContain("ADD --checksum=sha256:" + asset.sha256);
        expect(recipe).toContain("https://github.com/anza-xyz/" + asset.repo + "/releases/download/" + asset.tag + "/" + asset.file);
      }
    }
  });

  it("separates host architectures and v3 while sharing the v0 through v2 SDK", () => {
    expect(managedSdk("v0")).toBe(managedSdk("v2"));
    expect(managedSdk("v0")).not.toBe(managedSdk("v3"));
    for (const platform of ["linux", "darwin", "win32"]) {
      for (const arch of platform === "win32" ? ["x64"] : ["x64", "arm64"]) {
        const host = { platform, arch };
        const [, tools, sysroot] = sdkAssets("v0", host);
        if (platform === "win32") {
          for (const target of ["v0", "v3"] as const) {
            expect(sdkAssets(target, host)[2]).toEqual(sdkAssets(target, { platform: "linux", arch: "x64" })[1]);
          }
        } else expect(sysroot).toBeUndefined();
        expect(tools.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(tools.sha256).not.toBe(sdkAssets("v3", host)[1].sha256);
        expect(managedSdk("v3", host)).toContain(platform + "-" + arch);
      }
    }
    expect(() => sdkAssets("v0", { platform: "linux", arch: "ia32" })).toThrow(SetupUnavailable);
  });

  it("ignores staging directories and detects an incomplete managed installation", () => {
    const sdk = managedSdk("v0");
    write(path.join(sdk, "c/sbf.mk"));
    expect(() => findToolchain()).toThrow(ToolchainMissing);
    write(path.join(sdk, ".ready"));
    expect(() => findToolchain()).toThrow(/cache is incomplete/);
  });

  it("never overrides a configured SDK or v3 compiler", async () => {
    vi.stubEnv("TYPESOL_SBF_SDK", path.join(home, "explicit"));
    await expect(installSdk("v0")).rejects.toThrow(/TYPESOL_SBF_SDK/);
    vi.stubEnv("TYPEHELM_SBF_SDK", path.join(home, "modern"));
    await expect(installSdk("v0")).rejects.toThrow(/TYPEHELM_SBF_SDK/);
    vi.stubEnv("TYPEHELM_SBF_SDK", "");
    vi.stubEnv("TYPEHELM_V3_LLVM", path.join(home, "llvm"));
    await expect(recoverBuild(missing, "v3", true)).rejects.toBe(missing);
    expect(readdirSync(home)).toEqual([]);
  });

  it("rejects corrupted archives before tar extraction and removes partial downloads", async () => {
    const sdk = sdkAssets("v0")[0];
    write(path.join(home, "archives", sdk.tag, sdk.file), "not an SDK");
    await expect(recoverBuild(missing, "v0", true)).rejects.toThrow(/SHA-256 mismatch/);
    expect(readdirSync(path.dirname(managedSdk("v0")))).toEqual([]);
  });

  it("blocks a redirect outside the asset hosts without contacting the destination", async () => {
    vi.stubEnv("TYPEHELM_SDK_ARCHIVES", undefined);
    const request = vi.fn(async () => Response.redirect("https://example.org/asset"));
    vi.stubGlobal("fetch", request);
    await expect(recoverBuild(missing, "v0", true)).rejects.toThrow(/Unexpected SDK download redirect/);
    expect(request).toHaveBeenCalledTimes(1);
    expect(readdirSync(path.dirname(managedSdk("v0")))).toEqual([]);
  });

  it("leaves regular doctor read-only, even with automatic builds enabled", () => {
    vi.stubEnv("TYPEHELM_SETUP", "auto");
    const result = run(["doctor"]);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("Not ready to build");
    expect(result.stdout).toContain("typehelm doctor --fix");
    expect(existsSync(path.dirname(managedSdk("v0")))).toBe(false);
  });

  it("doctor --fix checks the project target, rejects invalid input and never creates wallet files", () => {
    write(path.join(home, "typehelm.json"), JSON.stringify({ programs: { a: { path: "programs/a.ts" } }, sbpf: "v3" }));
    expect(run(["doctor", "--fix", "extra"]).status).toBe(2);
    expect(run(["doctor", "--fix", "--sbpf", "bad"]).status).toBe(2);
    const result = run(["doctor", "--fix"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Checking solana-release");
    expect(existsSync(path.join(home, ".config/solana"))).toBe(false);
    expect(existsSync(path.join(home, "target"))).toBe(false);
  });

  it("keeps non-interactive builds offline by default and honors the opt-out", () => {
    const args = ["build", path.join(root, "examples/counter.ts"), "--out", path.join(home, "out")];
    expect(run(args).stderr).not.toContain("Checking solana-release");
    vi.stubEnv("TYPESOL_SETUP", "auto");
    expect(run(args).stderr).toContain("Checking solana-release");
    expect(run([...args, "--no-setup"]).stderr).not.toContain("Checking solana-release");
    vi.stubEnv("TYPEHELM_SETUP", "off");
    expect(run(args).stderr).not.toContain("Checking solana-release");
    expect(run([...args, "--auto"]).stderr).toContain("Checking solana-release");
  });

  it("rejects ambiguous flags and does not treat compilation failures as missing tools", async () => {
    expect(run(["build", "--auto", "--docker"]).status).toBe(2);
    expect(run(["build", "--auto", "--no-setup"]).status).toBe(2);
    const error = new Error("invalid program");
    await expect(recoverBuild(error, "v0", true)).rejects.toBe(error);
    write(path.join(home, "invalid.ts"), "export function (");
    const result = run(["build", "invalid.ts", "--auto"]);
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("Checking solana-release");
    expect(existsSync(path.dirname(managedSdk("v0")))).toBe(false);
  });

  it("only falls back on setup unavailability with a local daemon and compatible build flags", async () => {
    vi.stubEnv("TYPEHELM_SDK_ARCHIVES", undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 503 })),
    );
    if (process.platform !== "win32") {
      write(
        path.join(home, "docker"),
        '#!/bin/sh\ncase "$1" in context) echo unix:///var/run/docker.sock;; version) echo "29 linux/amd64";; *) exit 2;; esac\n',
      );
      await expect(recoverBuild(missing, "v0", true)).resolves.toBe("docker");
    }
    await expect(recoverBuild(missing, "v0", false)).rejects.toThrow(SetupUnavailable);
    vi.stubEnv("DOCKER_HOST", "ssh://remote.invalid");
    await expect(recoverBuild(missing, "v0", true)).rejects.toThrow(SetupUnavailable);
  });
});
