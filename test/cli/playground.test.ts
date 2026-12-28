import { once } from "node:events";
import { readFileSync } from "node:fs";
import { strFromU8, unzipSync } from "fflate";
import { describe, it, expect } from "vitest";
import { validate } from "../../scripts/playground.ts";
import { playgroundServer, portable } from "../../scripts/playground-server.ts";

describe("browser playground", () => {
  it("limits local runs to a single program", () => {
    expect(() => validate("../counter", "x")).toThrow();
    expect(() => validate("constructor", "x")).toThrow();
    expect(() => validate("reward", "x".repeat(12001))).toThrow();
    for (const source of ['import "./outside";', 'export * from "./x";', '/// <reference path="a.ts"/>', 'type T = import("./x").T;', 'import("fs");'])
      expect(() => validate("counter", source)).toThrow(/single file/);
  });

  it("packs only the selected program, portable settings and its test", () => {
    const data = JSON.parse(readFileSync("playground/runs.js", "utf8").trim().slice("const playground = ".length, -1));
    expect(data.version).toBe(JSON.parse(readFileSync("package.json", "utf8")).version);
    for (const name of ["counter", "reward"]) {
      const runs = data.demos[name];
      expect(runs).toHaveLength(4);
      expect(runs[3].error).toMatch(/bigint/);
      expect(runs[3].zip).toBeUndefined();
      for (const run of runs.slice(0, 3)) {
        const files = unzipSync(Buffer.from(run.zip, "base64"));
        expect(Object.keys(files).sort()).toEqual(
          [
            ".gitignore",
            "README.md",
            "package.json",
            "programs/" + name + ".ts",
            "programs/tsconfig.json",
            "tests/" + name + ".test.ts",
            "tests/scenario.ts",
            "tsconfig.json",
            "typehelm.json",
          ].sort(),
        );
        expect(strFromU8(files["programs/" + name + ".ts"])).toBe(run.source);
        expect(strFromU8(files["tests/scenario.ts"])).toContain('"typehelm/testing"');
        const pkg = JSON.parse(strFromU8(files["package.json"]));
        expect(pkg.devDependencies.typehelm).toBe("npm:@typehelm/cli@" + data.published);
        expect(pkg.scripts.fuzz).toBe("typehelm fuzz " + name);
        expect(JSON.parse(strFromU8(files["typehelm.json"])).programs[name].address).toBeUndefined();
        expect(run.idl.instructions.map((i: { name: string }) => i.name)).toContain(name === "counter" ? "increment" : "claim");
      }
    }
    expect(portable()).not.toMatch(/<script src=|<link rel="stylesheet"/);
  });

  it("serves the editor locally, rejects cross-origin runs and executes edited source in LiteSVM", async () => {
    const server = playgroundServer().listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const addr = server.address();
      if (!addr || typeof addr === "string") throw Error("No port");
      const base = "http://127.0.0.1:" + addr.port;
      const post = (source: string, origin = base) =>
        fetch(base + "/run", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ name: "counter", source }) });
      expect(await (await fetch(base)).text()).toContain('data-mode="live"');
      expect((await fetch(base + "/package.json")).status).toBe(404);
      expect((await post("x", "https://example.com")).status).toBe(403);
      expect((await post("a".repeat(50000))).status).toBe(413);
      const source = readFileSync("playground/counter.ts", "utf8");
      const response = await post(source.replace("5n;", "37n;"));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ before: { count: "0" }, after: { count: "37" } });
      const failed = await post(source.replace("5n;", "5;"));
      expect(await failed.json()).toMatchObject({ error: expect.stringMatching(/bigint/) });
    } finally {
      server.close();
    }
  }, 60000);
});
