/** Executed outside the checkout with the packed SDK and the offline runner. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { getAddressDecoder } from "@solana/kit";
import {
  createEconomicEvidence,
  createEconomicVerifier,
  createLandingCoordinator,
  deriveBusinessOperationId,
  resumeLandingExecution,
} from "@typehelm/cli/execution";
import { openObservedBrowserStore } from "@typehelm/cli/execution/wallet";
import { executeReservedWalletTransaction, executeProtectedBundle, openSqliteKeeperStore, recoverProtectedBundle } from "@typehelm/cli/execution/node";
import { decodeProof } from "@typehelm/cli/proofs";
import { decodeTransaction } from "@typehelm/cli/transactions";
import { discoverLiquidity, estimatePriorityFee, mintTransferFee, planComputeBudget, transferFee, validateVaultExtensions } from "@typehelm/cli/compute";
import { programHarness, svmConnection } from "@typehelm/cli/testing";
import { createMmoAdapter } from "./mmo-adapter.ts";
import { sdkRoot } from "./mmo-public.ts";

assert.equal(sdkRoot, join(process.cwd(), "node_modules/@typehelm/cli"));
for (const fn of [
  executeReservedWalletTransaction,
  openObservedBrowserStore,
  decodeProof,
  decodeTransaction,
  discoverLiquidity,
  estimatePriorityFee,
  createLandingCoordinator,
  createEconomicVerifier,
  createEconomicEvidence,
  resumeLandingExecution,
  executeProtectedBundle,
  recoverProtectedBundle,
  mintTransferFee,
  planComputeBudget,
  transferFee,
  programHarness,
  svmConnection,
])
  assert.equal(typeof fn, "function");
const vault = new DataView(new ArrayBuffer(165));
validateVaultExtensions(vault, false);
assert.throws(() => validateVaultExtensions(vault, true), /extension mismatch/);

const address = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const operation = {
  genesisHash: address(99),
  programAddress: address(100),
  scope: address(42),
  subject: address(43),
  beneficiary: address(3),
  action: "refund",
  nonce: 9007199254740993n,
};
const id = await deriveBusinessOperationId(operation);
// First P4.1 operation vector, including a nonce above Number.MAX_SAFE_INTEGER.
assert.equal(id, "op:v1:c79fb651a37bb78c5ca752ee6b9e704628d47722f2013cda2c05d7a5eb13077a");
const store = await openSqliteKeeperStore("consumer.sqlite", { create: true });
try {
  const adapter = createMmoAdapter(store, "first");
  const lease = await adapter.reserve(operation);
  assert(lease);
  try {
    assert.equal(lease.lease.operationId, id);
    assert.equal(await createMmoAdapter(store, "second").reserve(operation), null);
  } finally {
    lease.release();
  }
} finally {
  store.close();
}
