import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LiteSVM } from "litesvm";
import { expect, it } from "vitest";
import { build } from "../../src/compiler/index.ts";
import { generateClient } from "../../src/tools/clientgen.ts";
import { programHarness } from "../../src/testing.ts";

const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const hash = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const report = read("docs/program-comparison.json");
const proof = read("demo/evidence/devnet.json");
const manifest = read("demo/evidence/manifest.json");

it("ties both benchmark series to the published releases and the same fixtures", () => {
  const releases = [read("releases/0.51.0.json"), read("releases/typehelm/0.52.0.json")];
  const names = ["@typesol/cli@0.51.0", "@typehelm/cli@0.52.0"];
  expect(report.rounds).toBe(20);
  expect(report.address).toBe(proof.program);
  expect(report.compilers).toMatchObject(releases.map((r, i) => ({ name: names[i], commit: r.commit })));
  expect(report.results.map((row: { program: string }) => row.program)).toEqual(["counter", "vault", "reward"]);
  for (const row of report.results) {
    expect(hash(row.source)).toBe(row.sourceSHA256);
    expect(row.runs).toMatchObject(names.map((compiler) => ({ compiler })));
    for (const outcome of ["success", "rejected"]) {
      const stats = row.runs[0][outcome];
      expect(row.runs[1][outcome]).toEqual(stats);
      const samples = [...stats.samples].sort((a, b) => a - b);
      expect(samples).toHaveLength(20);
      expect(stats.median).toBe((samples[9] + samples[10]) / 2);
      expect(stats.p95).toBe(samples[18]);
    }
  }
});

it("derives the public player and rejects a second claim with the generated client", async () => {
  mkdirSync("out", { recursive: true });
  const dir = mkdtempSync(resolve("out/xp-test-"));
  try {
    const idl = read("demo/evidence/reward.json");
    expect(manifest.address).toBe(proof.program);
    expect(idl.address).toBe(proof.program);
    const built = build("playground/reward.ts", dir, proof.program);
    expect(built.idl).toEqual(idl);
    expect(hash(built.cPath)).toBe(manifest.inputs["target/reward/reward.c"]);
    const file = resolve(dir, "reward.client.ts");
    writeFileSync(file, generateClient(idl).source);
    const { reward } = await import(/* @vite-ignore */ pathToFileURL(file).href);
    const [player] = await reward.pdas.state({ owner: proof.owner });
    expect(player).toBe(proof.player);
    const binaries = [built.soPath];
    if (process.env.TYPEHELM_V3_LLVM) {
      expect(hash("demo/target/reward-v3.so")).toBe(manifest.sha256);
      expect(hash("demo/target/reward/reward.so")).toBe(read("demo/evidence/rebuild-v3.json").sha256);
      binaries.push("demo/target/reward-v3.so", "demo/target/reward/reward.so");
    }
    for (const binary of binaries) {
      const svm = new LiteSVM();
      svm.addProgramFromFile(reward.address, binary);
      const t = programHarness(svm, reward.address, idl);
      const owner = await t.wallet();
      const [state] = await reward.pdas.state({ owner });
      const claim = await reward.claim({ owner, state });
      t.ok(await t.send(owner, await reward.initialize({ owner })));
      const readPlayer = () => {
        const account = svm.getAccount(state);
        if (!account.exists) throw new Error("Missing player account");
        return reward.accounts.Player.decode(account.data);
      };
      expect(readPlayer()).toEqual({ owner: owner.address, xp: 0n, claimed: false });
      t.ok(await t.send(owner, claim));
      expect(readPlayer()).toEqual({ owner: owner.address, xp: BigInt(proof.xp), claimed: true });
      const before = svm.getAccount(state);
      const code = t.errorCode(await t.send(owner, claim));
      expect(code).toBe(proof.duplicateCode);
      expect(reward.isError({ InstructionError: [0n, { Custom: BigInt(code!) }] }, "AlreadyClaimed")).toBe(true);
      expect(svm.getAccount(state)).toEqual(before);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
