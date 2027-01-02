import type { Address } from "@solana/kit";
import {
  authorizeProtectedTransaction,
  bindBusinessOperation,
  createExecutionEvidence,
  createTransactionCoordinator,
  deriveBusinessOperationId,
  executeAuthorizedTransaction,
  type ApproveTransaction,
  type AuthorizationReference,
  type AuthorizationWindow,
  type BusinessOperation,
  type BusinessOperationBinding,
  type EvidencePolicy,
  type EvidenceReaders,
  type PermitAccess,
  type PermitStore,
  type ProtectedRelay,
  type TransactionCoordinatorOptions,
} from "@typehelm/cli/execution";
import {
  acquireExecutionReservation,
  createReservationKeeper,
  executeReservedTransaction,
  type OwnershipPolicy,
  type ReservationMembers,
  type KeeperStore,
  type KeeperWork,
} from "@typehelm/cli/execution/node";

export type ShadowJob = Omit<TransactionCoordinatorOptions, "store" | "protectedChannel"> & ReservationMembers & { approve: ApproveTransaction };
export function createMmoAdapter(store: KeeperStore, workerId: string, policy: OwnershipPolicy = {}) {
  policy = structuredClone(policy);
  const reserve = async (operation: BusinessOperation, prior?: BusinessOperationBinding, related: readonly BusinessOperation[] = []) => {
    const members = related.map((o) => ({ ...o }));
    const bound = await bindBusinessOperation(operation, prior);
    return acquireExecutionReservation(store.leases, bound, members, workerId, policy);
  };
  async function owned<T>(job: ShadowJob, run: (owner: NonNullable<Awaited<ReturnType<typeof reserve>>>) => Promise<T>) {
    const owner = await reserve(job.operation, undefined, job.related);
    if (!owner) throw Error("MMO operation already reserved");
    try {
      return await run(owner);
    } finally {
      owner.release();
    }
  }
  return {
    reserve,
    reserveOracle(scope: Pick<BusinessOperation, "genesisHash" | "programAddress" | "scope">, oracle: Address, epoch: bigint) {
      return reserve({ ...scope, action: "refresh-oracle", subject: oracle, nonce: epoch, beneficiary: scope.scope });
    },
    perform(job: ShadowJob) {
      return owned(job, async (owner) => {
        const coordinator = await createTransactionCoordinator({ ...job, store: owner.store });
        return coordinator.execute(job.approve);
      });
    },
    recover(job: ShadowJob) {
      return owned(job, (owner) => executeReservedTransaction(owner, job));
    },
    async schedule(job: ShadowJob, eligible: () => Promise<boolean>) {
      const { operation, approve, related, ...options } = job;
      const work: KeeperWork & ReservationMembers = { kind: "transaction", operation, approve, eligible, options, priority: "critical", related };
      const id = await deriveBusinessOperationId(operation);
      const keeper = createReservationKeeper(
        {
          store,
          workerId,
          concurrency: 1,
          resolve(key) {
            if (key !== id) throw Error("Foreign shadow job");
            return work;
          },
        },
        policy,
      );
      try {
        if (store.list().some((row) => row.id !== id)) throw Error("Expected isolated shadow queue");
        if ((await keeper.enqueue(work)) === "full") throw Error("Shadow queue full");
        const [event] = await keeper.poll({ reads: 64, sends: 1 });
        return event?.id === id ? event.outcome : "pending";
      } finally {
        await keeper.shutdown();
      }
    },
    authorizeSplit(job: ShadowJob, relay: ProtectedRelay, window: AuthorizationWindow, custody: Pick<PermitStore, "save">, now: () => bigint) {
      return owned(job, (owner) => authorizeProtectedTransaction({ ...job, store: owner.store }, relay, window, job.approve, custody, now));
    },
    relay(job: ShadowJob, relay: ProtectedRelay, reference: AuthorizationReference, access: PermitAccess) {
      return owned(job, (owner) => executeAuthorizedTransaction({ ...job, store: owner.store }, relay, reference, access));
    },
    walletHistory(job: ShadowJob, policy: EvidencePolicy, readers: EvidenceReaders) {
      return owned(job, async (owner) => (await createExecutionEvidence({ ...job, store: owner.store }, policy, readers)).inspect(owner.signal));
    },
  };
}
