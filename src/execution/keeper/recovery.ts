import { createExecutionCoordinator, resumeProofExecution } from "../coordinator.js";
import { createOperationJournal } from "../deduplication.js";
import { inheritHistoryIdentity } from "../history-policy.js";
import { deriveBusinessOperationId, snapshotOperation } from "../operation.js";
import type { acquireExecutionOwnership } from "../ownership.js";
import { taskMembers, encodeMembers } from "../ownership-policy.js";
import { createTransactionCoordinator, resumeTransactionExecution } from "../transaction-coordinator.js";
import type { KeeperContext, KeeperOutcome, KeeperRecord, KeeperWork } from "./types.js";

export type Owner = NonNullable<Awaited<ReturnType<typeof acquireExecutionOwnership>>>;
type NetworkWork = Exclude<KeeperWork, { kind: "read" }>;

export function requiresSend(task: KeeperRecord, existing: Owner["existing"]) {
  return task.kind !== "read" && (!existing || ["created", "planned", "prepared", "awaiting-signatures", "signed"].includes(existing.status));
}

class Gate extends Error {
  constructor(readonly outcome: KeeperOutcome) {
    super(outcome);
  }
}

async function approved<T>(request: () => Promise<T>) {
  try {
    return await request();
  } catch {
    throw new Gate("paused");
  }
}

// Meter SDK calls at the original RPC boundary. Forward methods with their
// original receiver, including Kit's dynamic RPCs and protected relays.
function network<T extends NetworkWork["options"]>(options: T, context: KeeperContext, read: () => void, send: () => void) {
  const { rpc, submission } = options;
  if (submission.rpcEvidence.rpc !== rpc) throw new Gate("paused");
  const wrap = <R extends object>(target: R): R =>
    new Proxy({} as R, {
      get(_, name) {
        const method = Reflect.get(target, name, target);
        if (typeof method !== "function") return method;
        return (...args: unknown[]) => {
          if (name === "sendTransaction") send();
          else read();
          return Reflect.apply(method, target, args);
        };
      },
    });
  const metered = submission.witnesses?.length ? inheritHistoryIdentity(wrap(rpc), rpc) : wrap(rpc);
  const { delivery, abortSignal } = submission;
  return {
    ...options,
    rpc: metered,
    submission: {
      ...submission,
      rpcEvidence: { ...submission.rpcEvidence, rpc: metered },
      abortSignal: abortSignal ? AbortSignal.any([abortSignal, context.signal]) : context.signal,
      witnesses: submission.witnesses?.map((witness) => inheritHistoryIdentity(wrap(witness), witness)),
      delivery:
        delivery.kind === "protected"
          ? {
              kind: "protected" as const,
              send: (...args: Parameters<typeof delivery.send>) => {
                send();
                return delivery.send(...args);
              },
            }
          : delivery,
    },
  };
}

export async function executeKeeperWork(task: KeeperRecord, owner: Owner, work: KeeperWork, signal: AbortSignal, allowSend: boolean): Promise<KeeperOutcome> {
  const operation = snapshotOperation(work.operation);
  if (
    work.kind !== task.kind ||
    encodeMembers(taskMembers(task)) !== encodeMembers(taskMembers(work)) ||
    operation.beneficiary !== task.operation.beneficiary ||
    (await deriveBusinessOperationId(operation)) !== task.id ||
    work.expiresAt !== task.expiresAt ||
    (work.priority ?? "normal") !== task.priority ||
    (work.readLimit ?? (work.kind === "read" ? 1 : 64)) !== task.readLimit
  )
    return "paused";
  const { existing, store } = owner;
  if (existing?.status === "pruned" || (existing && work.kind === "read")) return "paused";
  const expired = () => task.expiresAt !== undefined && Date.now() >= task.expiresAt;
  let remaining = task.readLimit;
  const read = () => {
    signal.throwIfAborted();
    if (remaining <= 0) throw new Gate("retry");
    remaining--;
  };
  const context: KeeperContext = {
    signal,
    async read(call) {
      read();
      return call(signal);
    },
  };
  function checkNew() {
    signal.throwIfAborted();
    if (expired()) throw new Gate(existing ? "paused" : "expired");
    if (!allowSend) throw new Gate("deferred");
    owner.assertCurrent();
  }
  function send() {
    checkNew();
    allowSend = false;
  }
  async function eligible(job: NetworkWork) {
    checkNew();
    if ((await job.eligible(context)) !== true) throw new Gate("blocked");
    checkNew();
  }
  // Never use elapsed wall time, shutdown or a lost response as permission
  // to start over. A pending step bypasses new-send gates for observation.
  try {
    signal.throwIfAborted();
    if (work.kind === "read") {
      if (expired()) return "expired";
      await work.run(context);
      return "completed";
    }
    const observing = !requiresSend(task, existing);
    if (!observing) await eligible(work);
    if (work.kind === "transaction") {
      const options = { ...network(work.options, context, read, send), operation, store };
      const coordinator = existing ? await resumeTransactionExecution(options, existing.executionId) : await createTransactionCoordinator(options);
      if (coordinator.status !== "ready") return result(coordinator.status);
      return result(
        await coordinator.execute(async (review) => {
          await eligible(work);
          const signers = await approved(() => work.approve(review));
          await eligible(work);
          return signers;
        }),
      );
    }
    const journal = await createOperationJournal(store, operation);
    try {
      const options = { ...network(work.options, context, read, send), journal, operationId: task.id };
      const proof = existing ? await resumeProofExecution(options, existing.executionId) : await createExecutionCoordinator(options);
      if (proof.status !== "ready") return result(proof.status);
      if (observing) return "ready";
      const review = await proof.prepareNextExecutionStep();
      await eligible(work);
      const signers = await approved(() => work.approve(review));
      await eligible(work);
      return result(await proof.submitExecutionStep(review, signers));
    } finally {
      journal.close();
    }
  } catch (error) {
    if (error instanceof Gate) return error.outcome;
    throw error;
  }
}
function result(status: string): KeeperOutcome {
  switch (status) {
    case "completed":
    case "cancelled":
    case "failed":
    case "pending":
    case "ready":
      return status;
    default:
      return "paused";
  }
}
