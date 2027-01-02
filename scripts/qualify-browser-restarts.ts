import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { qualifyWalletRecovery, type ColdSample } from "./qualify-wallet-recovery.ts";
import { percentiles } from "./adoption-metrics.ts";

export function browserReport(samples: readonly ColdSample[]) {
  const rows = [];
  for (const engine of ["chromium", "firefox", "webkit"])
    for (const version of [0, 1])
      for (const stage of ["signed", "accepted"]) {
        const group = samples.filter((s) => s.engine === engine && s.version === version && s.stage === stage);
        assert.equal(group.length, 10, "Incomplete restart group");
        rows.push({
          engine,
          version,
          stage,
          openMs: percentiles(group.map((s) => s.openMs)),
          inspectMs: percentiles(group.map((s) => s.inspectMs)),
          resumeMs: percentiles(group.map((s) => s.resumeMs)),
        });
      }
  assert.equal(samples.length, 120);
  return { schema: 1, cycles: samples.length, retries: 0, rows };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const samples: ColdSample[] = [];
  qualifyWalletRecovery((sample) => samples.push(sample));
  console.log(JSON.stringify(browserReport(samples), null, 2));
}
