import { it, expect } from "vitest";
import { qualifySchedules } from "../execution-faults.js";
import { states, perDriverVersion } from "../fixtures/production/failure-matrix.js";
import { changes, partitions } from "../fixtures/adoption/failure-matrix.js";

const full = process.env.TYPEHELM_ADOPTION_SWEEP === "1";
for (const { version, driver, change, title } of partitions) {
  it(
    title + (full ? " full" : " smoke"),
    async () => {
      expect(await qualifySchedules(driver, version, full, changes[change])).toBe(full ? perDriverVersion : states.length);
    },
    300000,
  );
}
