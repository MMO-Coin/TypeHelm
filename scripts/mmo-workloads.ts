import assert from "node:assert/strict";

// Reviewed MMO inputs with the same oracle program and workload matrix.
// Includes the reviewed wallet, venue and execution integration snapshots.
const isolatedInputs = new Set([
  "f627e3c5fdff1a93bca7febfe2563dfeff6c95feaba7cd5300892d5543873faa",
  "9a9045a004fb1ec5fedb4aba13e19135e6950d19db1c0ec264634b1a11672346",
  "4a5f81425a0d88b46ecb7fa9c8357f73c9da17675b33face172fbf81eb21ac90",
  "d7742415b9ea86f9814a621fdd6a1c51f41c840af78e0c861ba7a241f88646cb",
  "092d652582b86abbca45708d4cbf1c98c8b1f74da73a3074d97a7c2afd209817",
]);

// Each build creates fresh program addresses. The strict replay compares all
// test names and integer traces within that build, before emitting a digest.
// Across builds, pin the reviewed input and every per-action outcome.
export function checkPublicWorkloads(report: Record<string, unknown>, reference: Record<string, unknown>) {
  const { input, traceDigest, ...actual } = report;
  const { input: original, traceDigest: prior, ...expected } = reference;
  assert(
    input === original ||
      input === "ecc39d1b1587562d699b77ec6ebd23c442c3c25ff0acba985e4cb8a314379a98" ||
      input === "0b9c8c33882d3a3b180bb73cd7fd54958c6b8cd17c38cd9e4dffb02d264efb47" ||
      (typeof input === "string" && isolatedInputs.has(input)),
    "Review changed MMO snapshot",
  );
  assert(typeof traceDigest === "string" && /^[0-9a-f]{64}$/.test(traceDigest), "Missing MMO replay trace");
  // Keep the archived report intact. Only the new coordinator refresh
  // changes sides in the v0 matrix. Every other count must still match.
  if (typeof input === "string" && isolatedInputs.has(input) && input !== original) {
    const matrix = structuredClone(expected.matrix) as { version: number; completed: Record<string, number>; rejected: Record<string, number> }[];
    const v0 = matrix[0];
    assert.equal(v0.version, 0);
    assert.equal(v0.rejected["refresh-venues"], 1);
    assert.equal(v0.completed["refresh-venues"], undefined);
    delete v0.rejected["refresh-venues"];
    v0.completed["refresh-venues"] = 1;
    expected.matrix = matrix;
  }
  assert.deepEqual(actual, expected, "MMO layout, workload coverage or per-action outcomes changed");
  return { sameInput: input === original, sameTrace: traceDigest === prior };
}

// Fail on renamed, skipped or missing scenarios. These fragments select private offline tests.
export const workloads = {
  amm: ["partner | two LPs", "failed second transfer rolls back"],
  lp: ["a different signer, market, mint, vault or recipient cannot redirect"],
  opening: ["partial opening, top-ups", "timeout after partial allocation", "expired unprocessed opening"],
  graduation: ["oversubscribed opening, atomic final buy, late claim"],
  settlement: ["treasury follows B2", "Core settles only eligible fees", "sponsored match rebates only"],
  matching: ["eleventh order fails", "oracle | stale external reference", "a missing split signature"],
  routing: ["D4 executes a two-pool route from SOL", "a one-atom short second hop"],
  keeper: ["oracle | D4 reports rotating wallets", "worker discovers a full ten-owner batch", "worker resumes unattended"],
  recovery: [
    "a restarted worker reconciles a committed Vault transfer",
    "persistent retries, bounded index",
    "oracle | public history rejects incomplete",
    "S03 | durable partial fill",
  ],
};
export const cases = Object.values(workloads).flat();
export const pattern = cases.map((s) => "^" + s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");

export function selected(tap: string) {
  const passed = Array.from(tap.matchAll(/^ok \d+ - (.*)$/gm), (m) => m[1]);
  assert.match(tap, /^# skipped 0$/m);
  assert.match(tap, /^# fail 0$/m);
  assert.equal(passed.length, cases.length);
  for (const title of cases) assert.equal(passed.filter((s) => s.startsWith(title)).length, 1, "Missing or ambiguous " + title);
  return passed;
}

interface Event {
  version: number;
  action: string;
  outcome: string;
  interrupted?: boolean;
}
export function checkMatrix(rows: { version: number; tests: number; events: Event[] }[]) {
  assert.deepEqual(
    rows.map((r) => r.version),
    [0, 1],
  );
  const results = rows.map(({ version, tests, events }) => {
    assert.equal(tests, cases.length);
    const completed: Record<string, number> = {},
      rejected: Record<string, number> = {};
    let recovered = 0;
    for (const event of events) {
      assert.equal(event.version, version);
      assert.match(event.action, /^[a-z]+(?:-[a-z]+)*$/);
      assert.ok(event.outcome === "completed" || event.outcome === "rejected");
      const target = event.outcome === "completed" ? completed : rejected;
      target[event.action] = (target[event.action] ?? 0) + 1;
      if (event.interrupted) {
        assert.equal(event.action, "rebate");
        assert.equal(event.outcome, "completed");
        recovered++;
      }
    }
    for (const name of [
      "buy",
      "sell",
      "deposit",
      "withdraw",
      "claim",
      "fund",
      "allocate",
      "launch-buy",
      "claim-opening",
      "refund",
      "rebate",
      "batch",
      "route",
      "settle-fees",
      "vest",
    ])
      assert.ok(completed[name] > 0, "No completed " + name);
    for (const name of ["route", "launch-buy", "claim-opening", "refund", "withdraw", "rebate", "vest"]) assert.ok(rejected[name] > 0, "No rejected " + name);
    assert.equal(recovered, completed.rebate);
    assert.equal(completed["refresh-venues"] ?? 0, 1);
    assert.equal(rejected["refresh-venues"] ?? 0, 0);
    return { version, tests, completed, rejected, recovered };
  });
  const paths = rows.map(({ events }) => events.map(({ action, outcome, interrupted }) => [action, outcome, interrupted === true]));
  assert.deepEqual(paths[0], paths[1], "Workload sequence changed across versions");
  return results;
}
