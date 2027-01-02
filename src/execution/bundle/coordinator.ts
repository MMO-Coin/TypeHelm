import { duration } from "../../transactions/confirm.js";
import { serviceId } from "../delivery/receipt.js";
import { ExecutionError } from "../errors.js";
import { reserveOperations } from "../operation-reservation.js";
import { bundleBudget, checkTip } from "./budget.js";
import { combineReceipt, preflight, relayObservation } from "./delivery.js";
import { identify, invalid } from "./identity.js";
import { bundleJournal, bundleQuery, type BundleRecord } from "./journal.js";
import { planBundle } from "./planner.js";
import { reconcileBundle } from "./recovery.js";
import { signBundle } from "./review.js";
import type { ApproveBundle, BundleResult, ProtectedBundleOptions } from "./types.js";

function snapshot(input: ProtectedBundleOptions): ProtectedBundleOptions {
  const { relay, groups } = input;
  if (relay?.atomic !== true || typeof relay.send !== "function" || typeof relay.lookup !== "function" || !Array.isArray(groups))
    invalid("Expected an atomic bundle provider");
  duration(input.timeoutMs ?? 10000);
  return {
    ...input,
    relay: { atomic: true, channel: serviceId(relay.channel), send: relay.send.bind(relay), lookup: relay.lookup.bind(relay) },
    ...structuredClone({ policy: input.policy, related: input.related, ownership: input.ownership, tip: input.tip }),
    groups: groups.map(({ rpcEvidence, ...group }) => ({
      ...structuredClone(group),
      rpcEvidence: { ...rpcEvidence, operations: { ...rpcEvidence.operations } },
    })),
    simulateBundle: input.simulateBundle.bind(input),
    verifyEffects: input.verifyEffects.bind(input),
  };
}

async function coordinate(options: ProtectedBundleOptions, approve?: ApproveBundle): Promise<BundleResult> {
  const input = snapshot(options);
  input.abortSignal?.throwIfAborted();
  const plan = await identify(input);
  checkTip(input, plan);
  bundleBudget(input, []);
  const { leases, workerId, ownership, relay } = input;
  const held = await reserveOperations(leases, plan.primary, plan.related, workerId, ownership ?? {}, true);
  if (!held) throw new ExecutionError("EXECUTION_ALREADY_ACTIVE", "Bundle operations are already reserved");
  const { handle, heartbeatMs } = held;
  const lost = new AbortController();
  const signal = input.abortSignal ? AbortSignal.any([input.abortSignal, lost.signal]) : lost.signal;
  const check = () => {
    signal.throwIfAborted();
    handle.assertCurrent();
  };
  const heartbeat = setInterval(() => {
    try {
      handle.renew();
    } catch (error) {
      clearInterval(heartbeat);
      lost.abort(error);
    }
  }, heartbeatMs);
  heartbeat.unref?.();
  try {
    const journal = await bundleJournal(handle, plan, relay.channel);
    let record = journal.record;
    if (!record) {
      if (!approve) throw new ExecutionError("RECOVERY_REQUIRED", "No stored bundle to reconcile");
      const review = await planBundle(input, plan, signal);
      const { packets, members } = await signBundle(input, review, approve, signal, check);
      const query = await bundleQuery(plan, relay.channel, members);
      await preflight(input, review, signal);
      check();
      record = { intentId: plan.intentId, status: "submitting", members, receipt: null };
      await journal.save(record);
      check();
      const result = await relayObservation(input, query, signal, check, packets);
      record = { ...record, status: result === "disputed" ? "disputed" : "pending", receipt: result === "disputed" ? null : result };
      await journal.save(record);
    }
    const query = await bundleQuery(plan, relay.channel, record.members);
    const budget = bundleBudget(
      input,
      record.members.map((m) => ({ network: BigInt(m.network), priority: BigInt(m.priority) })),
    );
    if (record.status === "disputed") return Object.freeze({ ...query, budget, status: "disputed", receipt: record.receipt });
    const observed = combineReceipt(record.receipt, await relayObservation(input, query, signal, check));
    const receipt = observed === "disputed" ? record.receipt : observed;
    const status = observed === "disputed" ? "disputed" : await reconcileBundle(input, plan, record, receipt, signal);
    check();
    const next: BundleRecord = { ...record, status, receipt };
    if (status !== record.status || receipt !== record.receipt) await journal.save(next);
    return Object.freeze({ ...query, budget, status, receipt });
  } finally {
    clearInterval(heartbeat);
    handle.release();
  }
}

/** First admission can sign and hand off once. Existing records only reconcile. */
export function executeProtectedBundle(options: ProtectedBundleOptions, approve: ApproveBundle) {
  return coordinate(options, approve);
}
/** Read-only with respect to the chain and relay. No signing or submission path. */
export function recoverProtectedBundle(options: ProtectedBundleOptions) {
  return coordinate(options);
}
