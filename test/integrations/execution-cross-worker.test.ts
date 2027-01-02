import { fork } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { leaseFile } from "../execution-lease.js";
import { refund } from "../fixtures/production/operations.js";
import { acquireExecutionReservation } from "../../src/execution/operation-reservation.js";

function launch(path: string, index: number) {
  const child = fork(new URL("../execution-reservation-worker.mjs", import.meta.url), [path, String(index)], {
    execArgv: [],
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const exited = once(child, "exit");
  function receive() {
    return new Promise<unknown>((resolve, reject) => {
      const fail = () => {
        child.off("message", done);
        reject(Error("Reservation worker exited early"));
      };
      const done = (value: unknown) => {
        child.off("exit", fail);
        resolve(value);
      };
      child.once("exit", fail);
      child.once("message", done);
    });
  }
  return {
    child,
    exited,
    ready: receive(),
    send(message: object | string) {
      const result = receive();
      child.send(message);
      return result;
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    },
  };
}
const other = { ...refund, nonce: 2n };
it("admits one owner across 2, 8 and 32 processes racing in reverse order", async () => {
  const { path, open } = leaseFile();
  const db = await open(true);
  const workers = Array.from({ length: 32 }, (_, index) => launch(path, index));
  try {
    expect(await Promise.all(workers.map((w) => w.ready))).toEqual(Array(32).fill("ready"));
    for (const size of [2, 8, 32]) {
      const wave = workers.slice(0, size);
      const wins = await Promise.all(wave.map((worker, i) => worker.send({ operations: i % 2 ? [other, refund] : [refund, other] })));
      expect(wins.filter(Boolean)).toHaveLength(1);
      expect(await acquireExecutionReservation(db, refund, [], "observer")).toBeNull();
      expect(await acquireExecutionReservation(db, other, [], "observer")).toBeNull();
      await Promise.all(wave.map((w) => w.send("release")));
    }
    for (const w of workers) w.child.send("stop");
    await Promise.all(workers.map((w) => w.exited));
  } finally {
    await Promise.all(workers.map((w) => w.stop()));
  }
}, 120000);

it("rolls back the entire group when a process dies between inserts", async () => {
  const { path, open, track } = leaseFile();
  const db = await open(true);
  const worker = launch(path, 0);
  try {
    expect(await worker.ready).toBe("ready");
    expect(await worker.send({ operations: [refund, other], crash: true })).toBe("inside");
  } finally {
    await worker.stop();
  }
  const reader = track(new DatabaseSync(path, { readOnly: true }));
  expect(reader.prepare("SELECT * FROM execution_leases").all()).toEqual([]);
  const next = await acquireExecutionReservation(db, other, [refund], "restart");
  expect(next?.lease.generation).toBe(1);
  next?.release();
});
