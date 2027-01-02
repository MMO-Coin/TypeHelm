import { startLanding, type TransactionCoordinator, type TransactionCoordinatorOptions } from "./transaction-coordinator.js";
import { landingPolicy, type LandingPolicy } from "./rpc-policy.js";
import type { ExecutionId } from "./types.js";
import { ExecutionError } from "./errors.js";

/** Opt in without changing the defaults or stored contexts of existing coordinators. */
export function createLandingCoordinator(options: TransactionCoordinatorOptions, policy: LandingPolicy = {}): Promise<TransactionCoordinator> {
  return startLanding(options, landingPolicy(policy, options.rpc, options.submission.witnesses));
}

/** Reopens an existing landing journal. Only an unsent attempt can ask for fresh approval. */
export async function resumeLandingExecution(
  options: TransactionCoordinatorOptions,
  id: ExecutionId,
  policy: LandingPolicy = {},
): Promise<TransactionCoordinator> {
  if (!id) throw new ExecutionError("EXECUTION_ID_MISMATCH", "Missing landing execution ID");
  return startLanding(options, landingPolicy(policy, options.rpc, options.submission.witnesses), id);
}
