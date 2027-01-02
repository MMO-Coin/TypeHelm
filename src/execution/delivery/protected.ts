import { checkWindow, issueAuthorization, type AuthorizePacket } from "../authorization-reference.js";
import { ExecutionError } from "../errors.js";
import { assertFence } from "../fencing.js";
import { snapshotOperation } from "../operation.js";
import {
  createTransactionCoordinator,
  resumeProtectedTransaction,
  resumeTransactionExecution,
  type TransactionCoordinator,
  type TransactionCoordinatorOptions,
} from "../transaction-coordinator.js";
import type { ApproveTransaction } from "../transaction-review.js";
import type { ExecutionId } from "../types.js";
import { serviceId, validateReceipt } from "./receipt.js";
import { protectedResult, relayQuery } from "./reconciliation.js";
import type { AuthorizationReference, AuthorizationWindow, PermitAccess, PermitStore, ProtectedOptions, ProtectedRelay, RelayReceipt } from "./types.js";

// A handoff is single-use even when the caller's ordinary RPC retry budget is larger.
// Subsequent work on this binding only looks up the original signature.
function route(input: ProtectedOptions, provider: ProtectedRelay) {
  const channel = serviceId(provider.channel);
  const relay = { channel, send: provider.send.bind(provider), lookup: provider.lookup.bind(provider) };
  const { store } = input;
  let active: TransactionCoordinator | undefined;
  let attempted = false;
  let acknowledgement: RelayReceipt | "disputed" | undefined;
  const options: TransactionCoordinatorOptions = {
    ...input,
    operation: snapshotOperation(input.operation),
    protectedChannel: channel,
    wallets: input.wallets?.map((w) => ({ ...w })),
    submission: {
      ...input.submission,
      maxAttempts: 1,
      delivery: {
        kind: "protected",
        async send(packet, signal) {
          if (!active || attempted) throw new ExecutionError("RECOVERY_REQUIRED", "Protected handoff already attempted");
          const query = relayQuery(active, channel);
          signal.throwIfAborted();
          assertFence(store);
          attempted = true;
          const response = await relay.send(query, packet, signal);
          signal.throwIfAborted();
          try {
            acknowledgement = validateReceipt(query, response);
          } catch (error) {
            acknowledgement = "disputed";
            throw error;
          }
          if (acknowledgement.status === "rejected") throw new ExecutionError("RECOVERY_REQUIRED", "Relay rejected handoff");
          return query.signature;
        },
      },
    },
  };
  async function run(coordinator: TransactionCoordinator, approve?: ApproveTransaction) {
    active = coordinator;
    if (coordinator.status === "ready" || coordinator.status === "awaiting-signatures") {
      if (!approve) throw new ExecutionError("RECOVERY_REQUIRED", "Fresh approval required");
      await coordinator.execute(approve);
    }
    return protectedResult(coordinator, relay, options.submission.timeoutMs ?? 10000, options.submission.abortSignal, acknowledgement);
  }
  return { options, run };
}

export async function executeProtectedTransaction(input: ProtectedOptions, relay: ProtectedRelay, approve: ApproveTransaction, restart?: ExecutionId) {
  const { options, run } = route(input, relay);
  return run(restart === undefined ? await createTransactionCoordinator(options) : await resumeTransactionExecution(options, restart), approve);
}

/** The host receives the signed packet through save only. The returned reference is safe to keep separately. */
export async function authorizeProtectedTransaction(
  input: ProtectedOptions,
  relay: ProtectedRelay,
  window: AuthorizationWindow,
  approve: AuthorizePacket,
  custody: Pick<PermitStore, "save">,
  now: () => bigint,
) {
  const { options } = route(input, relay);
  const { notBefore, expiresAt } = window;
  checkWindow({ notBefore, expiresAt }, now(), true);
  const save = custody.save.bind(custody);
  return issueAuthorization(await createTransactionCoordinator(options), options, { notBefore, expiresAt }, approve, { save }, now);
}

export async function executeAuthorizedTransaction(input: ProtectedOptions, relay: ProtectedRelay, ref: AuthorizationReference, access: PermitAccess) {
  const { options, run } = route(input, relay);
  const permit = { store: { take: access.store.take.bind(access.store) }, now: access.now.bind(access) };
  const coordinator = await resumeProtectedTransaction(options, ref, permit);
  return run(coordinator, async () => []);
}

/** No wallet, custody access or new delivery is needed to check a possible landing. */
export async function reconcileProtectedTransaction(input: ProtectedOptions, relay: ProtectedRelay, original: ExecutionId | AuthorizationReference) {
  const { options, run } = route(input, relay);
  const coordinator = await resumeProtectedTransaction(options, original);
  return run(coordinator);
}
