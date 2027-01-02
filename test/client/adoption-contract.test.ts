import { readFileSync } from "node:fs";
import { expect, it, describe } from "vitest";
import { profiles } from "../../dist/authorization/policy.js";
import {
  checkAdoptionDeclarations,
  checkAdoptionFiles,
  checkAdoptionPackage,
  checkAdoptionRecovery,
  checkArchive,
  checkDefaults,
  checkSurface,
} from "../../scripts/check-adoption-baseline.ts";

const root = new URL("../../", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, root));
const load = (file: string) => JSON.parse(read("test/fixtures/adoption/" + file + ".json").toString());
const pkg = JSON.parse(read("package.json").toString());
describe("P3.16 adoption baseline", () => {
  it("checks every original declaration including the Node and wallet entry points", () => {
    checkAdoptionPackage(pkg);
    checkAdoptionDeclarations();
    const { runtime, declarations } = load("sdk-api");
    expect(Object.keys(pkg.exports)).toHaveLength(16);
    expect(Object.values(runtime).flatMap((m) => Object.keys(m as object))).toHaveLength(225);
    expect(Object.values(declarations).flatMap((m) => Object.keys(m as object))).toHaveLength(744);
    runtime["./execution/node"].openSqliteKeeperStore = "object";
    expect(() => checkSurface("runtime", runtime)).toThrow("openSqliteKeeperStore");
    delete declarations["./execution/wallet"].WalletExecutionOptions;
    expect(() => checkSurface("declarations", declarations)).toThrow("WalletExecutionOptions");
  }, 30000);
  it("keeps the original archive immutable while checking the active release", () => {
    expect(checkAdoptionFiles().package.version).toBe("0.60.0");
    expect(() => checkAdoptionPackage({ ...pkg, version: "0.60.0" })).toThrow("Changed package field: version");
    checkAdoptionPackage(pkg);
  });
  it("rejects route redirects, new private routes and dependency drift", () => {
    for (const key of ["./execution", "./execution/node", "./execution/wallet", "./execution/*"]) {
      expect(() => checkAdoptionPackage({ ...pkg, exports: { ...pkg.exports, [key]: pkg.exports["./client"] } })).toThrow("package routes");
    }
    expect(() => checkAdoptionPackage({ ...pkg, dependencies: {} })).toThrow("dependencies");
  });
  it("rejects a different archive and a weakened approval profile", () => {
    expect(() => checkArchive(Buffer.from("0.60.0"))).toThrow("SHA-256 mismatch");
    checkDefaults(profiles);
    for (const name of ["development", "governance", "council"] as const) {
      expect(() => checkDefaults({ ...profiles, [name]: { ...profiles[name], threshold: 1 } })).toThrow("approval thresholds");
    }
  });
  it.each(["baseline", "sdk-api", "operation-v1", "execution-journals", "storage-schemas", "mmo-workloads"])(
    "rejects changed %s bytes without writing fixtures",
    (name) => {
      expect(() =>
        checkAdoptionFiles((path) => {
          const bytes = read(path);
          if (path === "test/fixtures/adoption/" + name + ".json") bytes[0] ^= 1;
          return bytes;
        }),
      ).toThrow(/P3\.16 (inventory|fixture) changed/);
    },
  );
  it("recovers archived bindings and all 16 states under both versions across all stores", async () => {
    const now = Date.now;
    await checkAdoptionRecovery();
    expect(Date.now).toBe(now);
    const records = load("execution-journals") as { version: number; status: string; envelope: string }[];
    expect(records).toHaveLength(32);
    expect(new Set(records.map((r) => r.version + "/" + r.status)).size).toBe(32);
    for (const row of records) expect(row.envelope).not.toMatch(/privateKey|secretKey|signedTransaction|wireBytes|messageBytes/i);
  }, 120000);
  it("preserves the actual MMO reference workload including expected rejections", () => {
    const report = load("mmo-workloads");
    expect(report).toMatchObject({
      baseline: "0.55.0",
      candidate: "0.60.0",
      programs: 9,
      tests: 320,
      ammVectors: 1018,
      expectedErrors: 10,
      layoutChanges: ["core", "launch", "vault", "match", "simdex"],
    });
    const total = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
    expect(report.matrix).toHaveLength(2);
    for (const [version, row] of report.matrix.entries()) {
      expect([row.version, row.tests, total(row.completed), total(row.rejected), row.recovered]).toEqual([version, 22, 152 + version, 36 - version, 3]);
      expect(row.rejected["refresh-venues"] ?? 0).toBe(1 - version);
    }
  });
});
