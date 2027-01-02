import { AccountRole, address, getAddressDecoder, getAddressEncoder } from "@solana/kit";
import { inspectBrowserExecution, openObservedBrowserStore, executeWalletTransaction, type BrowserStorageEvent } from "@typehelm/cli/execution/wallet";
import { deriveBusinessOperationId, resumeTransactionExecution, type TransactionCoordinatorOptions, type OperationStore } from "@typehelm/cli/execution";

// Windows WebKit lacks native Ed25519. Keep the optional verifier in this test app only.
try {
  await crypto.subtle.importKey("raw", new Uint8Array(32), "Ed25519", false, ["verify"]);
} catch (error) {
  if (!(error instanceof DOMException) || error.name !== "NotSupportedError") throw error;
  const { install } = await import("@solana/webcrypto-ed25519-polyfill");
  install();
}

export type Stage = "prepared" | "approved" | "signed" | "accepted";
export type Action = "start" | "inspect" | "resume";
export type Host = {
  identity(): Promise<string>;
  sign(bytes: number[]): Promise<number[]>;
  deliver(wire: string): Promise<string>;
  historyPacket(signature: string): Promise<string | null>;
  review(): Promise<void>;
};
declare global {
  interface Window extends Host {
    run: typeof run;
    disconnect: () => void;
    change: (kind: "account" | "chain") => void;
    storageEvents: BrowserStorageEvent[];
    invalidateStore: () => Promise<void>;
    release: () => void;
    readRow: () => Promise<string | null>;
  }
}

const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const operation = { genesisHash: key(99), programAddress: key(100), scope: key(42), subject: key(43), action: "refund", nonce: 1n, beneficiary: key(3) };
const name = "browser-operations";
window.storageEvents = [];
const openStore = () => openObservedBrowserStore(name, (e) => window.storageEvents.push(e));
const display = (value: string) => (document.querySelector("output")!.textContent = value);
const reply = (value: unknown) => ({ send: async () => value });

function makeRpc(version: 0 | 1, pause: (stage: Stage) => Promise<void>) {
  async function history(signature: string) {
    if (!navigator.onLine) throw new Error("Offline");
    return window.historyPacket(signature);
  }
  return {
    getGenesisHash: () => reply(operation.genesisHash),
    getAccountInfo: () =>
      reply({ context: { slot: 101n }, value: { owner: "Feature111111111111111111111111111111111111", executable: false, data: ["AQAAAAAAAAAA", "base64"] } }),
    getLatestBlockhash: () => reply({ context: { slot: 100n }, value: { blockhash: key(15), lastValidBlockHeight: 700n } }),
    getBlockHeight: () => reply(100n),
    simulateTransaction: () => reply({ context: { slot: 101n }, value: { err: null, fee: 5000n, unitsConsumed: 50000n, loadedAccountsDataSize: 64000 } }),
    getSignatureStatuses: ([signature]: string[]) => ({
      send: async () => ({ context: { slot: 115n }, value: [(await history(signature)) ? { confirmationStatus: "confirmed", slot: 109n, err: null } : null] }),
    }),
    getTransaction: (signature: string) => ({
      send: async () => {
        const wire = await history(signature);
        return wire ? { slot: 109n, version, transaction: [wire, "base64"], meta: { err: null, fee: 5000n } } : null;
      },
    }),
    sendTransaction: (wire: string) => ({
      send: async () => {
        if (!navigator.onLine) throw new Error("Offline");
        const signature = await window.deliver(wire);
        await pause("accepted");
        return signature;
      },
    }),
  } as unknown as TransactionCoordinatorOptions["rpc"];
}

async function run(action: Action, version: 0 | 1, stop?: Stage) {
  let db: OperationStore | undefined;
  const pause = async (stage: Stage) => {
    if (stop !== stage) return;
    display(stage);
    await new Promise<void>((resolve) => {
      window.release = resolve;
    });
  };
  try {
    const opened = await openStore();
    db = opened;
    const store: OperationStore = {
      ...opened,
      async compareAndSwap(...args) {
        const committed = await opened.compareAndSwap(...args);
        if (committed && stop === "signed") {
          const saved = await inspectBrowserExecution(opened, operation);
          if ("state" in saved && saved.state.status === "signed") await pause("signed");
        }
        return committed;
      },
    };
    const saved = action === "start" ? null : await inspectBrowserExecution(store, operation);
    if (saved?.action === "recovery-required") return display(saved.action + "-" + saved.reason);
    if (saved && (action === "inspect" || saved.action === "stopped")) return display(saved.action + "-" + saved.state.status);
    const payer = address(await window.identity());
    const rpc = makeRpc(version, pause);
    const options: TransactionCoordinatorOptions = {
      operation,
      store,
      rpc,
      authority: payer,
      request: {
        version,
        feePayer: payer,
        instructions: [
          {
            programAddress: operation.programAddress,
            accounts: [
              { address: payer, role: AccountRole.WRITABLE_SIGNER },
              { address: operation.beneficiary, role: AccountRole.WRITABLE },
            ],
            data: Uint8Array.of(55, 8),
          },
        ],
      },
      policy: {
        version: 1,
        maxPriorityFeeLamports: 0n,
        maxTotalFeeLamports: 5000n,
        maxTipLamports: 0n,
        maxRentLamports: 0n,
        maxTransactions: 1,
        maxAttempts: 1,
      },
      submission: {
        rpcEvidence: { rpc, version, genesisHash: operation.genesisHash, operations: { submit: true, confirm: true, read: true } },
        delivery: { kind: "rpc" },
        timeoutMs: 5000,
      },
      verifyEffects: async (tx) =>
        tx.instructions.some(
          (ix) => ix.programAddress === operation.programAddress && ix.accounts?.[1]?.address === operation.beneficiary && ix.data?.[0] === 55,
        )
          ? "verified"
          : "mismatch",
    };
    if (saved && saved.action !== "fresh-approval") {
      const observed = await resumeTransactionExecution(options, saved.executionId);
      return display(observed.status);
    }
    const chain = "solana:localnet";
    const feature = {
      version: "1.0.0",
      supportedTransactionVersions: [0, 1],
      async signTransaction({ transaction }: { transaction: Uint8Array }) {
        await pause("approved");
        if (!connected) throw new Error("Wallet disconnected");
        return [{ signedTransaction: Uint8Array.from(await window.sign(Array.from(transaction))) }];
      },
    };
    let connected = true;
    let currentChain: "solana:localnet" | "solana:devnet" = chain;
    const account = { address: payer, publicKey: Uint8Array.from(getAddressEncoder().encode(payer)), chains: [chain], features: ["solana:signTransaction"] };
    const result = await executeWalletTransaction(
      options,
      {
        chain,
        wallets: [
          {
            address: payer,
            current: () =>
              connected ? { chain: currentChain, genesisHash: operation.genesisHash, account, features: { "solana:signTransaction": feature } } : null,
            subscribe(fn) {
              window.change = (kind) => {
                if (kind === "chain") currentChain = "solana:devnet";
                else account.address = key(8);
                fn();
              };
              window.disconnect = () => {
                connected = false;
                fn();
              };
              return () => {
                window.disconnect = () => {};
              };
            },
          },
        ],
        effects: { tokenAmounts: [], expectedBalanceChanges: [], minimumOutput: null },
        approve: async () => {
          await pause("prepared");
          await window.review();
          return true;
        },
      },
      saved?.executionId,
    );
    return display(result.status);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && typeof error.code === "string") return display(error.code);
    throw error;
  } finally {
    db?.close();
  }
}
window.invalidateStore = async () => {
  const db = await openStore();
  try {
    await new Promise<void>((resolve, reject) => {
      const upgrade = indexedDB.open(name, 2);
      upgrade.onsuccess = () => {
        upgrade.result.close();
        resolve();
      };
      upgrade.onerror = () => reject(upgrade.error);
    });
    await db.read(await deriveBusinessOperationId(operation));
  } finally {
    db.close();
  }
};
window.run = run;
window.readRow = async () => {
  const db = await openStore();
  try {
    return await db.read(await deriveBusinessOperationId(operation));
  } finally {
    db.close();
  }
};
display("ready");
