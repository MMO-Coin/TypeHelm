import { duration } from "../transactions/confirm.js";
import type { HistoryRpc } from "./reconciliation.js";

/** Optional history endpoints are read-only. Existing witnesses remain mandatory. */
export interface LandingPolicy {
  readonly observers?: readonly HistoryRpc[];
  /** Minimum remaining block heights before presenting an approval. */
  readonly minRemainingBlocks?: bigint;
  /** Extra read-only passes per submission or explicit reconciliation. */
  readonly observationRetries?: number;
  readonly pollIntervalMs?: number;
}

export function landingPolicy(input: LandingPolicy, primary: HistoryRpc, witnesses: readonly HistoryRpc[] = []) {
  const { minRemainingBlocks = 12n, observationRetries = 3, pollIntervalMs = 400, observers = [] } = input;
  if (
    typeof minRemainingBlocks !== "bigint" ||
    minRemainingBlocks < 1n ||
    minRemainingBlocks > 150n ||
    !Number.isSafeInteger(observationRetries) ||
    observationRetries < 0 ||
    observationRetries > 20 ||
    duration(pollIntervalMs) > 10000 ||
    !Array.isArray(observers) ||
    observers.length > 4
  )
    throw new RangeError("Invalid transaction landing policy");
  const providers = [primary, ...witnesses, ...observers];
  if (
    new Set(providers).size !== providers.length ||
    observers.some(
      (r) => !r || typeof r.getGenesisHash !== "function" || typeof r.getTransaction !== "function" || typeof r.getSignatureStatuses !== "function",
    )
  )
    throw new RangeError("Expected distinct history providers");
  return Object.freeze({
    minRemainingBlocks,
    observationRetries,
    pollIntervalMs,
    observers: Object.freeze([...observers]),
    witnesses: Object.freeze([...witnesses]),
  });
}
export type LandingSettings = ReturnType<typeof landingPolicy>;
