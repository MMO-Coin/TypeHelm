import type { TransactionVersion } from "../transactions/types.js";
import type { TransactionErrorCode } from "../transactions/errors.js";
import type { CheckpointAccount } from "./checkpoint.js";
import type { IncrementalProofOptions, IncrementalProofPlan } from "./incremental.js";
import type { TemporaryProofOptions, TemporaryProofPlan, TemporaryStep } from "./temporary.js";
import type { CheckpointExecutionPlan, ProofSelection } from "./planner.js";
import type { ProofFormat } from "./types.js";

export interface HybridProofOptions {
  /** Null is a confirmed miss. A supplied account must authenticate. */
  readonly checkpoint?: CheckpointAccount | null;
  /** Each session type needs its own rent quote and explicit limits. */
  readonly temporary?: TemporaryProofOptions;
  readonly incremental?: IncrementalProofOptions;
  /** Cap Merkle siblings per verifier instruction, independent of the compute budget. */
  readonly maxSiblingsPerInstruction?: number;
  readonly maxTransactions?: number;
  readonly maxTotalFeeLamports?: bigint;
}

type RoutePlan =
  | { readonly route: "direct"; readonly plan: ProofSelection }
  | { readonly route: "checkpoint"; readonly plan: Extract<CheckpointExecutionPlan, { status: "planned" }>["selected"] }
  | { readonly route: "temporary"; readonly plan: TemporaryProofPlan }
  | { readonly route: "incremental"; readonly plan: IncrementalProofPlan };

interface Identity {
  readonly route: RoutePlan["route"];
  readonly version: TransactionVersion;
  readonly format?: ProofFormat;
}
interface Cost extends Identity {
  readonly transactionCount: number;
  readonly totalWireBytes: number;
  readonly largestWireBytes: number;
  readonly totalFeeLamports: bigint | null;
  readonly rentLamports: bigint;
  readonly maxSiblingsPerInstruction: number;
}
export type HybridSelection = Cost & RoutePlan;
export type HybridRejection =
  | TransactionErrorCode
  | "CAPABILITIES_UNAVAILABLE"
  | "PROOF_FORMAT_UNSUPPORTED"
  | "TRANSACTION_COUNT_EXCEEDED"
  | "SIBLING_LIMIT_EXCEEDED"
  | "CHECKPOINT_UNAVAILABLE"
  | "FULL_PATH_REQUIRED";
export type HybridCandidate =
  (Cost & { readonly eligible: true }) | (Identity & { readonly eligible: false; readonly reason: HybridRejection; readonly wireBytes?: number });
export type HybridProofPlan = { readonly candidates: readonly HybridCandidate[] } & (
  { readonly status: "planned"; readonly selected: HybridSelection } | { readonly status: "blocked"; readonly selected: null }
);

function summarize(choice: RoutePlan, depth: number): Cost {
  const { route, plan } = choice;
  let steps: readonly TemporaryStep[];
  let totalFeeLamports: bigint | null;
  let rentLamports = 0n;
  if (route === "temporary" || route === "incremental") {
    steps = [plan.open, ...plan.writes, ...(route === "incremental" ? plan.advances : []), plan.finish];
    totalFeeLamports = plan.totalFeeLamports;
    rentLamports = plan.rentLamports;
  } else {
    steps = [plan];
    totalFeeLamports = plan.fees.transactionFeeLamports;
  }
  return {
    route,
    version: plan.version,
    ...(route === "direct" ? { format: plan.format } : {}),
    transactionCount: steps.length,
    totalWireBytes: steps.reduce((n, s) => n + s.size.wireBytes, 0),
    largestWireBytes: Math.max(...steps.map((s) => s.size.wireBytes)),
    totalFeeLamports,
    rentLamports,
    maxSiblingsPerInstruction: route === "incremental" ? Math.max(...plan.advances.map((a) => a.count)) : depth,
  };
}

/** Record only summaries for the alternatives. Only the chosen plan is executable. */
export class HybridChoices {
  private readonly candidates: HybridCandidate[] = [];
  private readonly eligible: HybridSelection[] = [];
  constructor(private readonly options: HybridProofOptions) {}
  reject(identity: Identity, reason: HybridRejection, wireBytes?: number) {
    this.candidates.push({ ...identity, eligible: false, reason, wireBytes });
  }
  add(choice: RoutePlan, depth: number) {
    const cost = summarize(choice, depth);
    const { maxSiblingsPerInstruction, maxTransactions, maxTotalFeeLamports } = this.options;
    const identity = { route: cost.route, version: cost.version, format: cost.format };
    if (maxSiblingsPerInstruction !== undefined && cost.maxSiblingsPerInstruction > maxSiblingsPerInstruction)
      return this.reject(identity, "SIBLING_LIMIT_EXCEEDED");
    if (maxTransactions !== undefined && cost.transactionCount > maxTransactions) return this.reject(identity, "TRANSACTION_COUNT_EXCEEDED");
    if (maxTotalFeeLamports !== undefined) {
      if (cost.totalFeeLamports === null) return this.reject(identity, "FEE_UNAVAILABLE");
      if (cost.totalFeeLamports > maxTotalFeeLamports) return this.reject(identity, "FEE_CAP_EXCEEDED");
    }
    this.candidates.push({ ...cost, eligible: true });
    this.eligible.push({ ...cost, ...choice });
  }
  result(): HybridProofPlan {
    const candidates = this.candidates;
    if (!this.eligible.length) return { status: "blocked", selected: null, candidates };
    const count = Math.min(...this.eligible.map((c) => c.transactionCount));
    let tied = this.eligible.filter((c) => c.transactionCount === count);
    // Ignore fees across the entire tie if any quote is missing. Never price an unknown fee at zero.
    if (tied.every((c) => c.totalFeeLamports !== null)) {
      const minimum = tied.reduce((n, c) => (c.totalFeeLamports! < n ? c.totalFeeLamports! : n), tied[0].totalFeeLamports!);
      tied = tied.filter((c) => c.totalFeeLamports === minimum);
    }
    // Stable order preserves F1 before F2. Prefer fewer locks on rent, v0,
    // then an authenticated subtree when it reduces work on that version.
    tied.sort((a, b) =>
      a.rentLamports !== b.rentLamports
        ? a.rentLamports < b.rentLamports
          ? -1
          : 1
        : a.version - b.version || a.maxSiblingsPerInstruction - b.maxSiblingsPerInstruction,
    );
    return { status: "planned", selected: tied[0], candidates };
  }
}
