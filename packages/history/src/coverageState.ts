import type { Coverage, CoverageSummary } from "./coverage.js";
import { HistoryError } from "./errors.js";
import type { VerificationLimits } from "./limits.js";
import type { PositionRange } from "./manifest.js";
import type { VerificationResult } from "./types.js";

export interface Entry {
  location?: PositionRange;
  revision: bigint;
  digest: string;
  verified: boolean;
  disputed: boolean;
  blocked: boolean;
  execution: VerificationResult["execution"];
  parentSlot?: bigint;
  previousBlockhash?: string;
  transactionsHash?: string;
}

interface State {
  query?: PositionRange;
  limits: VerificationLimits;
  known: bigint;
  slots: CoverageSummary["slots"];
  entries: Map<bigint, Entry>;
  /** Only the private paged tracker counts positions outside its one-row staging map. */
  pagedRetrieved?: bigint;
  verified: bigint;
  disputed: bigint;
  ready: bigint;
}

// Only the tracker writes this state. Cursors read it without trusting a
// caller's summary, a serialized cursor or the separate retrieval cache.
export const states = new WeakMap<Coverage, State>();

export function stateOf(coverage: Coverage) {
  const state = states.get(coverage);
  if (!state) throw new HistoryError("MISSING_EVIDENCE", "Expected a live coverage tracker");
  return state;
}

export function ready(entry: Entry) {
  return entry.verified && !entry.blocked && !entry.disputed;
}

export function retrievedEntry(digest: string): Entry {
  return { revision: 1n, digest, verified: false, disputed: false, blocked: false, execution: "unknown" };
}

/** Run the ordinary synchronous coverage transition on one detached row. */
export function stageFinding(tracker: Coverage, position: bigint, prior: Entry | undefined) {
  const state = stateOf(tracker);
  const draft = Object.freeze({ ...tracker });
  const entries = new Map<bigint, Entry>();
  if (prior) entries.set(position, { ...prior });
  const staged = { ...state, entries };
  states.set(draft, staged);
  return {
    draft,
    entries,
    commit() {
      state.ready = staged.ready;
      state.verified = staged.verified;
      state.disputed = staged.disputed;
      if (!prior) state.pagedRetrieved = (state.pagedRetrieved ?? 0n) + 1n;
    },
  };
}
