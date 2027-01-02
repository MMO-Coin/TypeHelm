import { describe, expect, it } from "vitest";
import { benchmarkPackets, measurePacket, type PacketCase } from "../../scripts/bench-proofs.ts";

const standard: PacketCase = { version: 0, format: "F2", accounts: 8, signers: 1, sponsored: false, metadataBytes: 32, depth: 23 };
describe("proof packet qualification", () => {
  it("reproduces the frozen sizes and counts the extra account and sponsor", () => {
    expect(measurePacket({ ...standard, format: "F1" })).toMatchObject({ wireBytes: 1284, fits: false });
    expect(measurePacket(standard)).toMatchObject({ wireBytes: 1208, remainingBytes: 24, writableAccounts: 2 });
    expect(measurePacket({ ...standard, accounts: 9 })).toMatchObject({ wireBytes: 1241, remainingBytes: -9 });
    expect(measurePacket({ ...standard, format: "checkpoint", accounts: 9 })).toMatchObject({ wireBytes: 773 });
    expect(measurePacket({ ...standard, version: 1, sponsored: true, signers: 2 })).toMatchObject({ wireBytes: 1314, writableAccounts: 2 });
    expect(measurePacket({ ...standard, accounts: 1 })).toMatchObject({ shapeOnly: true, writableAccounts: 1 });
    expect(measurePacket({ ...standard, batch: "checks" })).toMatchObject({ instructionCount: 3, writableAccounts: 3 });
  });
  it("resolves overlapping lookups once and rejects deactivated or incompatible tables", () => {
    expect(measurePacket({ ...standard, lookup: "active" })).toMatchObject({ wireBytes: 1025, lookups: 7 });
    expect(measurePacket({ ...standard, lookup: "overlap" })).toMatchObject({ wireBytes: 1059, lookups: 7 });
    expect(() => measurePacket({ ...standard, lookup: "expired" })).toThrow(/deactivat/);
    expect(() => measurePacket({ ...standard, lookup: "active", version: 1 })).toThrow(/static account/);
    expect(() => measurePacket({ ...standard, format: "checkpoint", depth: 22 })).toThrow();
  });
  it("qualifies both sides of each packet limit and preserves the entire matrix", () => {
    const { totals, rows, summary } = benchmarkPackets(true);
    expect(totals).toEqual({ cases: 6996, fits: 3461 });
    expect(rows).toHaveLength(totals.cases);
    for (const version of [0, 1])
      for (const format of ["F1", "F2", "checkpoint"]) {
        const id = "v" + version + "/" + format;
        const limit = version === 0 ? 1232 : 4096;
        expect(summary["boundary/" + id]).toEqual({ cases: 2, fits: 1, min: limit, max: limit + 1 });
        expect(summary["paths/" + id].cases).toBe(format === "checkpoint" ? 24 : 1536);
        const cases = rows!.filter((r) => r.version === version && r.format === format);
        expect(new Set(cases.map((r) => r.depth)).size).toBe(format === "checkpoint" ? 1 : 64);
        expect(new Set(cases.map((r) => r.accounts)).size).toBe(16);
        expect(new Set(cases.map((r) => r.signers)).size).toBe(5);
        expect(cases.every((r) => r.wireBytes + r.remainingBytes === limit && r.fits === r.remainingBytes >= 0)).toBe(true);
      }
  }, 60000);
});
