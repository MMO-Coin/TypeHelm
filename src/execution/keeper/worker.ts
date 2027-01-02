import { bounded } from "../../transactions/confirm.js";
import { ExecutionError } from "../errors.js";
import { nextKeeperState, type RetryLimits } from "./backoff.js";
import { executeKeeperWork, type Owner } from "./recovery.js";
import type { KeeperEvent, KeeperOptions, KeeperOutcome, KeeperRecord } from "./types.js";

export async function runKeeperTask(
  options: Pick<KeeperOptions, "store" | "resolve"> & RetryLimits & { timeoutMs: number },
  task: KeeperRecord,
  owner: Owner,
  allowSend: boolean,
  shutdown: AbortSignal,
): Promise<KeeperEvent> {
  const { id } = task;
  const signal = AbortSignal.any([shutdown, owner.signal]);
  let outcome: KeeperOutcome;
  try {
    try {
      outcome = await bounded(options.timeoutMs, signal, (child) => executeKeeperWork(task, owner, options.resolve(id), child, allowSend));
    } catch (error) {
      if (signal.aborted) outcome = "interrupted";
      else if (error instanceof ExecutionError && ["EXECUTION_ID_MISMATCH", "INVALID_EXECUTION_INTENT", "JOURNAL_CORRUPTED"].includes(error.code))
        outcome = "paused";
      else outcome = "retry";
    }
    if (owner.signal.aborted) return { id, outcome: "interrupted" };
    const update = nextKeeperState(task, outcome, Date.now(), options);
    options.store.finish(task, owner.lease, update);
    return { id, outcome: update?.phase === "paused" ? "paused" : outcome };
  } finally {
    owner.release();
  }
}
