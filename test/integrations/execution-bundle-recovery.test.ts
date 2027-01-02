import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { deserialize, serialize } from "node:v8";
import { key } from "../proof-f2.js";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { acquireExecutionOwnership, executeProtectedBundle as execute, recoverProtectedBundle as recover } from "../../src/execution/node.js";
import { bundleExample, receipt } from "../execution-bundle.js";

it("reconciles lost acknowledgement using the same ordered signatures", async () => {
  const f = await bundleExample();
  f.send.mockImplementation(async (q, wires) => {
    f.land(q, wires);
    throw Error("response lost");
  });
  const done = await execute(f.options, f.approve);
  expect(done.status).toBe("completed");
  expect(f.lookup.mock.calls[0][0]).toEqual(f.send.mock.calls[0][0]);
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
});
it("never converts a rejected or unobserved bundle to public transaction sends", async () => {
  const f = await bundleExample();
  f.send.mockImplementation(async (q) => receipt(q, "rejected"));
  f.lookup.mockResolvedValue(null);
  const result = await execute(f.options, f.approve);
  expect(result.status).toBe("pending");
  expect(result.receipt?.status).toBe("rejected");
  await execute(f.options, f.approve);
  expect(f.approve).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  expect(f.verifyEffects).not.toHaveBeenCalled();
});
it("persists the send barrier before a process interruption and recovers without a packet or signer", async () => {
  const f = await bundleExample();
  const controller = new AbortController();
  f.send.mockImplementationOnce(async (q, wires) => {
    f.land(q, wires);
    controller.abort(Error("interrupted"));
    throw controller.signal.reason;
  });
  await expect(execute({ ...f.options, abortSignal: controller.signal }, f.approve)).rejects.toThrow(/interrupted/);
  f.leases.close();
  const reader = f.file.track(new DatabaseSync(f.file.path, { readOnly: true }));
  const rows = reader.prepare("SELECT CAST(payload AS TEXT) AS payload FROM execution_leases").all();
  const raw = JSON.stringify(rows);
  expect(raw).toContain("submitting");
  for (const wire of f.state.history.values()) expect(raw).not.toContain(wire);
  const leases = await f.file.open();
  const restarted = { ...f.options, leases, workerId: "recovered" };
  expect((await recover(restarted)).status).toBe("completed");
  expect((await execute(restarted, f.approve)).status).toBe("completed");
  await expect(acquireExecutionOwnership(leases, f.groups[1].operation, "peer")).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
  expect(f.approve).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
});
it("keeps partial history pending until every member and the joint effects are present", async () => {
  const f = await bundleExample();
  f.state.visible = 1;
  const waiting = await execute(f.options, f.approve);
  expect(waiting.status).toBe("pending");
  expect(f.verifyEffects).not.toHaveBeenCalled();
  f.state.visible = 2;
  f.verifyEffects.mockResolvedValueOnce("unknown");
  expect((await recover(f.options)).status).toBe("pending");
  expect((await recover(f.options)).status).toBe("completed");
  expect(f.send).toHaveBeenCalledOnce();
});
it("requires provider landing evidence as well as the finalized block", async () => {
  const f = await bundleExample();
  f.lookup.mockResolvedValueOnce(null);
  expect((await execute(f.options, f.approve)).status).toBe("pending");
  expect(f.verifyEffects).not.toHaveBeenCalled();
  expect((await recover(f.options)).status).toBe("completed");
});
it.each(["relay", "order", "gap", "slot", "member", "fee", "effects", "receipt", "signature"] as const)(
  "disputes conflicting %s evidence without a second send",
  async (issue) => {
    const f = await bundleExample();
    if (issue === "relay") f.lookup.mockImplementation(async (q) => receipt(q, "rejected"));
    if (issue === "receipt") f.lookup.mockImplementation(async (q) => receipt({ ...q, signatures: [...q.signatures].reverse() }, "landed"));
    if (issue === "order" || issue === "gap" || issue === "signature")
      f.send.mockImplementationOnce(async (q, p) => {
        f.land(q, p);
        if (issue === "order") f.state.block.reverse();
        if (issue === "gap") f.state.block.splice(1, 0, q.signatures[0]);
        if (issue === "signature") f.state.wire = p[1];
        return receipt(q, "accepted");
      });
    if (issue === "slot") f.state.slot++;
    if (issue === "member") f.state.failed = true;
    if (issue === "fee") f.state.fee++;
    if (issue === "effects") f.verifyEffects.mockResolvedValue("mismatch");
    const result = await execute(f.options, f.approve);
    expect(result.status).toBe("disputed");
    expect((await recover(f.options)).status).toBe("disputed");
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.methods.sendTransaction).not.toHaveBeenCalled();
  },
);
it("binds member order, channel and aggregate limits across restart", async () => {
  const f = await bundleExample(4);
  await execute(f.options, f.approve);
  const groups = [...f.groups];
  [groups[1], groups[2]] = [groups[2], groups[1]];
  for (const changed of [{ groups }, { relay: { ...f.options.relay, channel: "another" } }, { policy: { ...f.options.policy, maxTotalFeeLamports: 90000n } }]) {
    await expect(recover({ ...f.options, ...changed })).rejects.toMatchObject({ code: "EXECUTION_ID_MISMATCH" });
  }
  expect(f.send).toHaveBeenCalledOnce();
});
it("refuses an absent or corrupt restart record", async () => {
  const f = await bundleExample();
  await expect(recover(f.options)).rejects.toMatchObject({ code: "RECOVERY_REQUIRED" });
  const approve = vi.fn(f.approve);
  await execute(f.options, approve);
  const db = f.file.track(new DatabaseSync(f.file.path));
  db.exec("UPDATE execution_leases SET payload=CAST(payload || 'x' AS BLOB) WHERE length(payload)>100");
  await expect(execute(f.options, approve)).rejects.toMatchObject({ code: "JOURNAL_CORRUPTED" });
  expect(approve).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenCalledOnce();
});
it("recovers a worker that exited inside relay.send without releasing its lease", async () => {
  const f = await bundleExample();
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("../execution-bundle-worker.mjs", import.meta.url))], {
    input: serialize({
      file: f.file.path,
      groups: f.groups.map(({ operation, request }) => ({ operation, request })),
      tip: f.tip,
      policy: f.options.policy,
      channel: f.options.relay.channel,
      blockhash: key(15),
    }),
    timeout: 20000,
  });
  expect(child.status, child.stderr.toString()).toBe(47);
  const { groups, query, packets } = deserialize(child.stdout);
  f.groups.forEach((g, i) => Object.assign(g, groups[i]));
  f.land(query, packets);
  await expect(recover(f.options)).rejects.toMatchObject({ code: "EXECUTION_ALREADY_ACTIVE" });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60000);
  expect(await execute(f.options, f.approve)).toMatchObject({ status: "completed", signatures: query.signatures });
  expect(f.approve).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
  expect(f.methods.sendTransaction).not.toHaveBeenCalled();
}, 30000);
