import assert from "node:assert/strict";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openSqliteLeaseStore } from "@typehelm/cli/execution/node";
import type { BusinessOperationId } from "@typehelm/cli/execution";
import { latency } from "./bench-recovery.ts";

const id = ("op:v1:" + "7a".repeat(32)) as BusinessOperationId;
if (parentPort && workerData?.type === "typehelm-contention") {
  const store = await openSqliteLeaseStore(workerData.path, { busyTimeoutMs: workerData.busyTimeoutMs });
  const port = parentPort;
  let lease: ReturnType<typeof store.acquire>;
  port.on("message", (action) => {
    if (action === "acquire") {
      lease = store.acquire(id, workerData.name);
      port.postMessage(Boolean(lease));
    } else if (action === "release") {
      lease?.release();
      port.postMessage(true);
    } else {
      store.close();
      port.close();
    }
  });
  port.postMessage(true);
}
export async function benchmarkConcurrency(rounds = 50, workersCount = 2) {
  assert(Number.isSafeInteger(workersCount) && workersCount >= 2 && workersCount <= 32);
  assert(Number.isSafeInteger(rounds) && rounds > 0);
  const dir = mkdtempSync(join(tmpdir(), "typehelm-workers-"));
  const path = join(dir, "lease.db");
  const workers: Worker[] = [];
  const busyTimeoutMs = workersCount > 2 ? 5000 : 250;
  const signal = AbortSignal.timeout(120000);
  const receive = (worker: Worker) => once(worker, "message", { signal }).then(([value]) => value);
  try {
    (await openSqliteLeaseStore(path, { create: true })).close();
    await Promise.all(
      Array.from({ length: workersCount }, (_, i) => {
        const name = "worker-" + i;
        const worker = new Worker(new URL(import.meta.url), { workerData: { type: "typehelm-contention", path, name, busyTimeoutMs } });
        workers.push(worker);
        return receive(worker);
      }),
    );
    const timings: number[] = [];
    for (let i = 0; i < rounds; i++) {
      const before = performance.now();
      const owners = await Promise.all(
        workers.map((worker) => {
          const result = receive(worker);
          worker.postMessage("acquire");
          return result;
        }),
      );
      assert.equal(owners.filter((value) => value === true).length, 1, "Concurrent lease holders");
      assert(owners.every((v) => typeof v === "boolean"));
      const winner = workers[owners.indexOf(true)];
      const released = receive(winner);
      winner.postMessage("release");
      assert(await released);
      timings.push(performance.now() - before);
    }
    return { rounds, busyTimeoutMs, contentions: rounds, roundMs: latency(timings) };
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
