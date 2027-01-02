import { bounded } from "../../transactions/confirm.js";
import type { TransactionCoordinator } from "../transaction-coordinator.js";
import { validateReceipt } from "./receipt.js";
import type { ProtectedRelay, ProtectedResult, RelayQuery, RelayReceipt } from "./types.js";

export function relayQuery(coordinator: TransactionCoordinator, channel: string): RelayQuery {
  const { operationId, executionId, entry } = coordinator;
  const signature = entry.state.signature;
  if (!signature) throw new Error("Missing signed execution");
  return Object.freeze({ channel, operationId, executionId, signature });
}

/** Relay evidence describes handoff. Only the coordinator can establish landing and effects. */
export async function protectedResult(
  coordinator: TransactionCoordinator,
  relay: ProtectedRelay,
  timeoutMs: number,
  signal?: AbortSignal,
  acknowledgement?: RelayReceipt | "disputed",
): Promise<ProtectedResult> {
  const { operationId, executionId, status } = coordinator;
  const signature = coordinator.entry.state.signature ?? null;
  let observation: ProtectedResult["relay"] = "unavailable";
  if (signature) {
    const query = relayQuery(coordinator, relay.channel);
    try {
      const received = await bounded(timeoutMs, signal, (s) => relay.lookup(query, s));
      if (received === null) observation = "missing";
      else {
        try {
          observation = validateReceipt(query, received);
        } catch {
          observation = "disputed";
        }
      }
    } catch {
      signal?.throwIfAborted();
    }
    if (
      acknowledgement === "disputed" ||
      (acknowledgement &&
        typeof observation === "object" &&
        (acknowledgement.receiptId !== observation.receiptId ||
          (acknowledgement.status === "rejected" && observation.status !== "rejected") ||
          (acknowledgement.status === "accepted" && observation.status === "rejected")))
    )
      observation = "disputed";
  }
  const rejected =
    (typeof observation === "object" && observation.status === "rejected") || (typeof acknowledgement === "object" && acknowledgement.status === "rejected");
  const conflict = observation === "disputed" || (rejected && !!coordinator.entry.state.receipt);
  return Object.freeze({ operationId, executionId, signature, status: conflict ? "disputed" : status, relay: observation, acknowledgement });
}
