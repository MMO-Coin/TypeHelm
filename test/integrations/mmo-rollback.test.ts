import { expect, it } from "vitest";
import { rehearse } from "../../scripts/mmo-rehearsal.ts";

for (const scenario of ["partial", "accepted", "corrupt"] as const) {
  it.each([0, 1] as const)("rolls back " + scenario + " on v%i, keeping legacy evidence and pending holds", async (version) => {
    const dispatched = scenario === "partial" ? 0 : 1;
    expect(await rehearse(scenario, version)).toEqual({
      scenario,
      version,
      lane: "portable",
      inventory: 3,
      unresolved: 1,
      generation: "9007199254740993",
      mode: "legacy",
      sends: dispatched,
      approvals: dispatched,
      economics: dispatched ? "matched" : "unchanged",
    });
  });
}
