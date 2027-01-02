import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { bindBusinessOperation } from "@typehelm/cli/execution";
import { inspectExecutionMigration, migrationReport, type LegacyExecution } from "@typehelm/cli/execution/node";
import { digest, openCutover } from "../../scripts/mmo-cutover.ts";
import { rehearse } from "../../scripts/mmo-rehearsal.ts";
import { refund } from "../fixtures/production/operations.js";
import { key } from "../proof-f2.js";

for (const scenario of ["candidate", "adopted"] as const) {
  it.each([0, 1] as const)("activates " + scenario + " once on v%i and retains the unresolved submission", async (version) => {
    expect(await rehearse(scenario, version)).toEqual({
      scenario,
      version,
      lane: "portable",
      inventory: 3,
      unresolved: 1,
      generation: "9007199254740993",
      mode: scenario,
      sends: 1,
      approvals: 1,
      economics: "matched",
    });
  });
}
const fresh = { key: "missed", status: "signed", operation: refund } as const;
async function setup(extra: LegacyExecution[] = []) {
  const snapshot = digest("archive"),
    installation = digest("installation");
  const plan = await inspectExecutionMigration(snapshot, [fresh, ...extra]);
  const review = {
    binding: await bindBusinessOperation(refund),
    migration: migrationReport(plan).digest,
    snapshot,
    inventory: plan.sourceDigest,
    installation,
    authority: key(1),
    generation: 9007199254740993n,
  };
  const dir = mkdtempSync(join(tmpdir(), "mmo-gate-")),
    path = join(dir, "control.sqlite"),
    file = join(dir, "holds.json");
  const gate = openCutover(path, review, true);
  const peer = openCutover(path, review);
  return {
    review,
    path,
    gate,
    peer,
    file,
    plan,
    publish: () => gate.publish(plan, file, snapshot, installation),
    close() {
      peer.close();
      gate.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

it("binds both writers to the reviewed source, installation, holds and explicit selection", async () => {
  const { gate, path, review, publish, plan, file, close } = await setup();
  try {
    expect(() => gate.switchMode("candidate", { file })).toThrow();
    gate.switchMode("shadow");
    expect(gate.ticket("legacy").mode).toBe("shadow");
    expect(() => gate.ticket("sdk")).toThrow();
    expect(publish).toThrow();
    gate.switchMode("disabled");
    expect(() => gate.switchMode("candidate", { file })).toThrow();
    expect(() => gate.publish(plan, file, digest("other source"), review.installation)).toThrow();
    expect(() => gate.publish(plan, file, review.snapshot, digest("drift"))).toThrow();
    publish();
    gate.switchMode("candidate", { file });
    expect(() => gate.switchMode("adopted", { file })).toThrow();
    for (const change of [
      { generation: review.generation - 1n },
      { authority: key(5) },
      { snapshot: digest("different") },
      { binding: { ...review.binding, beneficiary: key(4) } },
    ]) {
      expect(() => openCutover(path, { ...review, ...change })).toThrow(/review mismatch/);
    }
    writeFileSync(file, "{}");
    expect(() => gate.switchMode("adopted", { file, explicit: true })).toThrow(/digest/);
  } finally {
    close();
  }
});

it("invalidates old tickets and excludes a second writer during an asynchronous dispatch", async () => {
  const { gate, peer, publish, file, review, close } = await setup();
  const { binding, authority, generation } = review;
  const send = vi.fn(async () => {});
  try {
    const stale = peer.ticket("legacy");
    gate.switchMode("disabled");
    publish();
    gate.switchMode("candidate", { file });
    const sdk = gate.ticket("sdk"),
      rival = peer.ticket("sdk");
    await expect(peer.dispatch(stale, binding, authority, generation, send)).rejects.toThrow(/Stale/);
    await expect(peer.dispatch(sdk, binding, key(2), generation, send)).rejects.toThrow();
    await expect(peer.dispatch(sdk, binding, authority, generation - 1n, send)).rejects.toThrow();
    await expect(peer.dispatch(sdk, { ...binding, beneficiary: key(4) }, authority, generation, send)).rejects.toThrow();
    await gate.dispatch(sdk, binding, authority, generation, async () => {
      expect(() => peer.switchMode("reconcile-only")).toThrow(/busy/);
      await expect(peer.dispatch(rival, binding, authority, generation, send)).rejects.toThrow(/busy/);
    });
    expect(send).not.toHaveBeenCalled();
    gate.switchMode("reconcile-only");
    expect(() => peer.switchMode("legacy")).toThrow(/Unresolved/);
  } finally {
    close();
  }
});

it("keeps a legacy dispatch fenced after an acknowledgement failure", async () => {
  const { gate, peer, review, publish, file, close } = await setup();
  try {
    await expect(
      gate.dispatch(gate.ticket("legacy"), review.binding, review.authority, review.generation, async () => {
        throw Error("timeout");
      }),
    ).rejects.toThrow("timeout");
    peer.switchMode("disabled");
    publish();
    expect(() => peer.switchMode("candidate", { file })).toThrow();
    peer.switchMode("reconcile-only");
    expect(() => peer.switchMode("legacy")).toThrow();
  } finally {
    close();
  }
});

it("refuses duplicate, disputed or unmapped legacy obligations", async () => {
  for (const extra of [
    { ...fresh, key: "second" },
    { ...fresh, key: "other", operation: { ...refund, beneficiary: key(7) } },
    { key: "missing", status: "corrupt" },
  ] as const) {
    const { gate, publish, close } = await setup([extra]);
    try {
      gate.switchMode("disabled");
      expect(publish).toThrow(/uniquely/);
      expect(gate.read().published).toBe(0);
    } finally {
      close();
    }
  }
});
