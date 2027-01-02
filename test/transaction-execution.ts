import { AccountRole, blockhash, generateKeyPairSigner, getSignatureFromTransaction, type Address } from "@solana/kit";
import { vi } from "vitest";
import { decodeTransaction } from "../src/transactions/decode.js";
import { createMemoryOperationStore } from "../src/execution/operation-store.js";
import type { TransactionCoordinatorOptions } from "../src/execution/transaction-coordinator.js";
import type { EffectResult } from "../src/execution/transaction-recovery.js";
import { refund } from "./fixtures/production/operations.js";
import { reply, status } from "./execution-retry.js";
import { key } from "./proof-f2.js";

export async function transactionExample(version: 0 | 1 = 0) {
  const payer = await generateKeyPairSigner();
  const { genesisHash, programAddress, beneficiary } = refund;
  const instructions = [
    {
      programAddress,
      accounts: [
        { address: payer.address, role: AccountRole.WRITABLE_SIGNER },
        { address: beneficiary, role: AccountRole.WRITABLE },
      ],
      data: Uint8Array.of(55, 8),
    },
  ];
  const store = createMemoryOperationStore();
  const control: {
    hide: boolean;
    err: unknown;
    fee: bigint;
    loaded?: { writable: Address[]; readonly: Address[] };
    height: bigint;
    level: "confirmed" | "finalized";
  } = {
    hide: false,
    err: null,
    fee: 5000n,
    height: 100n,
    level: "confirmed",
  };
  let packet: string | undefined;
  const methods = {
    getGenesisHash: () => reply(genesisHash),
    getAccountInfo: () =>
      reply({ context: { slot: 101n }, value: { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] } }),
    getLatestBlockhash: vi.fn(() => reply({ context: { slot: 100n }, value: { blockhash: blockhash(key(15)), lastValidBlockHeight: 700n } })),
    getBlockHeight: () => reply(control.height),
    simulateTransaction: vi.fn(() =>
      reply({ context: { slot: 101n }, value: { err: null, fee: 5000n, unitsConsumed: 50000n, loadedAccountsDataSize: 64000 } }),
    ),
    getSignatureStatuses: vi.fn(() => (packet && !control.hide ? status(control.level, control.err) : status())),
    getTransaction: vi.fn(() =>
      reply(
        packet && !control.hide
          ? { slot: 109n, version, transaction: [packet, "base64"], meta: { err: control.err, fee: control.fee, loadedAddresses: control.loaded } }
          : null,
      ),
    ),
    sendTransaction: vi.fn((wire: string) => ({
      send: async () => {
        packet = wire;
        return getSignatureFromTransaction(decodeTransaction(wire, control.loaded));
      },
    })),
  };
  const rpc = methods as unknown as TransactionCoordinatorOptions["rpc"];
  const verifyEffects = vi.fn(async (): Promise<EffectResult> => "verified");
  const options: TransactionCoordinatorOptions = {
    store,
    rpc,
    operation: refund,
    authority: payer.address,
    verifyEffects,
    policy: {
      version: 1,
      maxPriorityFeeLamports: 500n,
      maxTotalFeeLamports: 6000n,
      maxRentLamports: 0n,
      maxTipLamports: 0n,
      maxTransactions: 1,
      maxAttempts: 2,
    },
    request: { version, feePayer: payer.address, instructions },
    submission: {
      rpcEvidence: { rpc, genesisHash, version, operations: { submit: true, confirm: true, read: true } },
      delivery: { kind: "rpc" },
      delayMs: 1,
      timeoutMs: 2000,
    },
  };
  const approve = vi.fn(async () => [payer]);
  return { payer, options, store, methods, approve, verifyEffects, instructions, control };
}
