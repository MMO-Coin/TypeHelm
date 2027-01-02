import { mkdtempSync, rmSync } from "node:fs";
import { fork } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { onTestFinished, vi } from "vitest";
import { openSqliteLeaseStore } from "../src/execution/node/sqlite-leases.js";
import { refundId } from "./fixtures/production/operations.js";
import type { BusinessOperationId } from "../src/execution/operation.js";

export const operationId = refundId as BusinessOperationId;
export const lost = { code: "RECOVERY_REQUIRED" };
export const unavailable = { code: "JOURNAL_UNAVAILABLE" };
export function worker(path: string, mode: "race" | "crash", index = 0) {
  const child = fork(new URL("./execution-lease-worker.mjs", import.meta.url), [path, mode, String(index)], {
    execArgv: [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exit = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  onTestFinished(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await exit;
  });
  function receive<T>() {
    return new Promise<T>((resolve, reject) => {
      const fail = () => reject(Error("Lease worker exited before replying"));
      child.once("exit", fail);
      child.once("message", (msg: T) => {
        child.off("exit", fail);
        resolve(msg);
      });
      child.once("error", reject);
    });
  }
  const ready = receive<string>();
  return { child, exit, ready, receive };
}
export function leaseFile() {
  const directory = mkdtempSync(join(tmpdir(), "typehelm-lease-"));
  const path = join(directory, "executions.sqlite");
  const handles: { close(): void }[] = [];
  onTestFinished(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const h of handles.reverse()) h.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  function track<T extends { close(): void }>(h: T) {
    handles.push(h);
    return h;
  }
  const open = async (create = false) => track(await openSqliteLeaseStore(path, { create, busyTimeoutMs: 0 }));
  return { path, open, track };
}
