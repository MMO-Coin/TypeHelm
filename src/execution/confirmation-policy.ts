import { pause } from "../swap-retry.js";
import type { ReconciliationResult } from "./reconciliation.js";
import type { LandingSettings } from "./rpc-policy.js";

/** No send capability. Once a packet may have landed, only observe. */
export async function observeLanding(read: () => Promise<ReconciliationResult>, policy: LandingSettings, signal?: AbortSignal, initial?: ReconciliationResult) {
  let result = initial ?? (await read());
  for (let i = 0; i < policy.observationRetries && result.status === "unknown" && result.reason !== "aborted" && result.reason !== "claimed"; i++) {
    await pause(policy.pollIntervalMs, signal);
    result = await read();
  }
  return result;
}
