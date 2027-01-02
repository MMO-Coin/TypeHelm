import { it, expect } from "vitest";
import { deriveBusinessOperationId } from "../../src/execution/operation.js";
import { refund } from "../fixtures/production/operations.js";
import { leaseFile, worker } from "../execution-lease.js";

it("admits one owner for 2, 10 and 100 worker connections across ten processes", async () => {
  const { path, open } = leaseFile();
  const db = await open(true);
  const keys = await Promise.all([2n, 10n, 100n].map((nonce) => deriveBusinessOperationId({ ...refund, nonce })));
  const workers = Array.from({ length: 10 }, (_, index) => worker(path, "race", index));
  await Promise.all(workers.map((w) => w.ready));
  const results = await Promise.all(
    workers.map((w) => {
      const reply = w.receive<{ contenders: number; wins: number }[]>();
      w.child.send({ keys });
      return reply;
    }),
  );
  for (const [i, count] of [2, 10, 100].entries()) {
    expect(results.reduce((n, result) => n + result[i].contenders, 0)).toBe(count);
    expect(results.reduce((n, result) => n + result[i].wins, 0)).toBe(1);
    expect(db.acquire(keys[i], "late")).toBeNull();
  }
  expect(await Promise.all(workers.map((w) => w.exit))).toEqual(Array(10).fill(0));
}, 90000);
