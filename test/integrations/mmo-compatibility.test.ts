import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { adaptVersion, integerTrace, layout, pins, qualify, snapshot } from "../../scripts/qualify-mmo.ts";

function example(address = "program", linked = "peer") {
  return {
    address,
    metadata: { name: "example" },
    instructions: [
      {
        name: "redeem",
        discriminator: [1, 2, 3, 4, 5, 6, 7, 8],
        accounts: [
          { name: "wallet", signer: true, writable: true, pda: { seeds: [1, 2, 3] } },
          { name: "other", address: linked },
        ],
      },
    ],
    accounts: [{ name: "receipt", discriminator: [8, 7, 6, 5, 4, 3, 2, 1] }],
    types: [{ name: "receipt", fields: [{ name: "amount", type: "u64" }] }],
    errors: [{ code: 6001, msg: "closed" }],
  };
}

describe("MMO compatibility gate", () => {
  it("copies only source modules and detects a changed application snapshot", () => {
    const dir = mkdtempSync(join(tmpdir(), "shadow-input-"));
    try {
      const src = join(dir, "app");
      const dest = join(dir, "copy");
      mkdirSync(join(src, "integration"), { recursive: true });
      mkdirSync(join(src, "src"));
      for (const file of ["market.mjs", "wallet.json", "market.csv", "journal.sqlite"]) writeFileSync(join(src, "integration", file), "fixture");
      writeFileSync(join(src, "src", "market.ts"), "one");
      const original = snapshot(src, dest);
      expect(readdirSync(join(dest, "integration"))).toEqual(["market.mjs"]);
      expect(snapshot(dest)).toBe(original);
      writeFileSync(join(src, "src", "market.ts"), "two");
      expect(snapshot(src)).not.toBe(original);
      expect(snapshot(dest)).toBe(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("keeps only program counts and layout digests in the fixture", () => {
    expect(Object.keys(pins).sort()).toEqual(["baseline", "candidate", "programs", "schema"]);
    expect(pins).toMatchObject({ schema: 1, baseline: "0.55.0", candidate: "0.60.0" });
    expect(Object.keys(pins.programs)).toEqual(["amm", "core", "launch", "vault", "match", "simdex", "simmulti", "simtriple"]);
    for (const row of Object.values(pins.programs) as Record<string, unknown>[]) {
      expect(Object.keys(row).sort()).toEqual(["accounts", "errors", "instructions", "pdas", "sha256"]);
      expect(row.sha256).toMatch(/^[a-f0-9]{64}$/);
      for (const key of ["accounts", "instructions", "pdas", "errors"]) expect(Number.isSafeInteger(row[key]) && Number(row[key]) >= 0).toBe(true);
    }
  });

  const names = new Map([
    ["program", "example"],
    ["peer", "linked"],
  ]);
  const expected = layout(example(), names);

  it("normalizes fresh identities without erasing which program an account references", () => {
    expect(
      layout(
        example("fresh", "new"),
        new Map([
          ["fresh", "example"],
          ["new", "linked"],
        ]),
      ),
    ).toEqual(expected);
    expect(layout(example("program", "program"), names)).not.toEqual(expected);
  });

  it.each(["signer", "writable", "seeds", "discriminator", "layout", "error", "order"])("rejects a change to %s even with identical counts", (field) => {
    const idl = example();
    const accounts = idl.instructions[0].accounts;
    switch (field) {
      case "signer":
        accounts[0].signer = false;
        break;
      case "writable":
        accounts[0].writable = false;
        break;
      case "seeds":
        accounts[0].pda!.seeds.reverse();
        break;
      case "discriminator":
        idl.accounts[0].discriminator[0]++;
        break;
      case "layout":
        idl.types[0].fields[0].type = "u128";
        break;
      case "error":
        idl.errors[0].code++;
        break;
      case "order":
        accounts.reverse();
        break;
    }
    expect(layout(idl, names).sha256).not.toBe(expected.sha256);
  });

  it("detects one-atom differences beyond safe JS numbers, reordered payments and changed rejection codes", () => {
    const trace = (...values: unknown[]) => {
      const t = integerTrace(true);
      values.forEach(t.record);
      return t.finish();
    };
    const amount = 1n << 100n;
    const original = trace(amount, 1n, 6002, "1 2 3 4");
    expect(original).toMatchObject({ amounts: 2, codeRange: 1, rows: 1 });
    expect(trace(amount + 1n, 1n, 6002, "1 2 3 4")).not.toEqual(original);
    expect(trace(1n, amount, 6002, "1 2 3 4")).not.toEqual(original);
    expect(trace(amount, 1n, 6003, "1 2 3 4")).not.toEqual(original);
    expect(trace(amount, 1n, 6002, "1 2 3 5")).not.toEqual(original);
    expect(JSON.stringify(original)).not.toContain(amount.toString());
  });

  it("changes only the candidate version expectations and stops on a missing guard", () => {
    const first = "assert.equal(manifest.compiler, '0.55.0')";
    const second = "assert.equal(read(resolve(root, 'package.json')).version, '0.55.0')";
    const other = "assert.equal(result, '0.55.0')";
    expect(adaptVersion("lite.mjs", [first, second, other].join("\n"))).toBe(
      [first.replace("0.55.0", "0.60.0"), second.replace("0.55.0", "0.60.0"), other].join("\n"),
    );
    expect(() => adaptVersion("lite.mjs", first)).toThrow(/guards/);
  });

  const { TYPEHELM_MMO_ROOT: source, TYPEHELM_MMO_BASELINE: baseline } = process.env;
  if (source || baseline) {
    it("compares both strict builds and replays the private offline suites", () => {
      if (!source || !baseline) throw Error("Both MMO inputs are required");
      const report = qualify(source, baseline);
      expect(Object.keys(report.artifacts)).toEqual(Object.keys(pins.programs));
      expect(report.offlineTests).toBeGreaterThanOrEqual(152);
      expect(report.traces["lite.mjs"]).toMatchObject({ rows: 1008, codeRange: 10 });
    }, 600000);
  }
});
