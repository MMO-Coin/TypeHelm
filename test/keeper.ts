import { vi } from "vitest";
import type { KeeperOptions, KeeperWork } from "../src/execution/keeper/types.js";
import { createKeeper } from "../src/execution/keeper/scheduler.js";
import { openSqliteKeeperStore } from "../src/execution/node/sqlite-keeper.js";
import { deriveBusinessOperationId } from "../src/execution/operation.js";
import { leaseFile } from "./execution-lease.js";
import { refund } from "./fixtures/production/operations.js";
import { key } from "./proof-f2.js";
import { transactionExample } from "./transaction-execution.js";

export const budget = { reads: 256, sends: 4 };
export function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
export function observation(nonce: number, market = 42) {
  return { operation: { ...refund, scope: key(market), nonce: BigInt(nonce) }, kind: "read" as const, run: vi.fn(async () => {}) };
}
export async function paymentJob(version: 0 | 1 = 0) {
  const sample = await transactionExample(version);
  const work = { kind: "transaction" as const, operation: refund, options: sample.options, approve: sample.approve, eligible: vi.fn(async () => true) };
  return { ...sample, work };
}
export async function keeperFixture() {
  const { path, track } = leaseFile();
  const open = async (create = false) => track(await openSqliteKeeperStore(path, { create }));
  const store = await open(true);
  const registry = new Map<string, KeeperWork>();
  const resolve = vi.fn((id: string) => registry.get(id)!);
  function keeper(settings: Partial<KeeperOptions> = {}) {
    return createKeeper({ store, workerId: "worker", resolve, ...settings });
  }
  async function register(work: KeeperWork) {
    const id = await deriveBusinessOperationId(work.operation);
    registry.set(id, work);
    return id;
  }
  return { store, open, keeper, resolve, register, path };
}
