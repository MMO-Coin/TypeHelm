import type { ExecutionStatus } from "../../../src/execution/types.js";
import type { RestartAction } from "../../../src/execution/journal.js";

export const recovery = {
  created: "fresh-approval",
  planned: "fresh-approval",
  prepared: "fresh-approval",
  "awaiting-signatures": "fresh-approval",
  signed: "fresh-approval",
  submitting: "reconcile",
  submitted: "reconcile",
  unknown: "reconcile",
  reconciling: "reconcile",
  disputed: "disputed",
  confirmed: "verify-receipt",
  finalized: "verify-receipt",
  failed: "verify-receipt",
  blocked: "stopped",
  expired: "stopped",
  cancelled: "stopped",
} as const satisfies Record<ExecutionStatus, RestartAction>;

export const states = Object.keys(recovery) as ExecutionStatus[];
export const versions = [0, 1] as const;
export const drivers = ["memory", "sqlite", "indexeddb"] as const;
export const commits = ["lost-ack", "competing-writer", "stale-write"] as const;
export const reads = ["unavailable", "truncated", "checksum", "cluster", "program", "session"] as const;
export const forbidden = ["planned", "prepared", "awaiting-signatures", "signed", "submitting", "submitted"] as const;
export const perDriverVersion = states.length * commits.length * reads.length * forbidden.length;

// The qualification runner requires named evidence for every case and version.
export const failures = {
  process: ["before-preparation", "after-preparation", "wallet-review", "signed-before-send", "before-rpc-response"],
  network: ["lost-response", "rpc-unavailable", "blockhash-expiry", "wrong-cluster"],
  storage: ["duplicate-worker", "sqlite-lock", "corrupt-database", "lease-expiry"],
  delivery: ["partial-upload", "missing-account", "closed-account", "sponsor-unavailable", "fee-cap", "stale-authority"],
  dispute: ["conflicting-providers", "unknown-history"],
} as const;
export type Failure = (typeof failures)[keyof typeof failures][number];
export const label = (version: 0 | 1, key: Failure) => "v" + version + " " + key;
export const scheduleLabel = (version: 0 | 1, driver: (typeof drivers)[number]) => "v" + version + " " + driver + " journal schedules";
