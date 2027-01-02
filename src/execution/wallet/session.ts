import { bytesEqual, getAddressEncoder } from "@solana/kit";
import { TransactionCompatibilityError } from "../../transactions/errors.js";
import { signingFeature } from "./capabilities.js";
import type { ExecutionWallet, WalletChain } from "./types.js";

export class WalletSessionError extends Error {
  readonly name = "WalletSessionError";
  constructor(readonly code: "WALLET_DISCONNECTED" | "WALLET_CHANGED" | "WALLET_REJECTED") {
    super(code);
  }
}

export function openWalletSession(wallets: readonly ExecutionWallet[], chain: WalletChain, genesisHash: string, external?: AbortSignal) {
  const controller = new AbortController();
  const signal = external ? AbortSignal.any([controller.signal, external]) : controller.signal;
  const unsubscribe: (() => void)[] = [];
  function invalidate() {
    controller.abort(new WalletSessionError("WALLET_CHANGED"));
  }
  function close() {
    for (const dispose of unsubscribe.splice(0)) dispose();
  }
  try {
    signal.throwIfAborted();
    const members = wallets.map((wallet) => {
      const { address, partialSigning, maxWireBytes } = wallet;
      const key = getAddressEncoder().encode(address);
      unsubscribe.push(wallet.subscribe(invalidate));
      function read() {
        signal.throwIfAborted();
        const connection = wallet.current();
        if (!connection) throw new WalletSessionError("WALLET_DISCONNECTED");
        const { account } = connection;
        if (!/^solana:[a-zA-Z0-9_-]+$/.test(chain) || connection.chain !== chain || connection.genesisHash !== genesisHash || !account.chains.includes(chain))
          throw new TransactionCompatibilityError("CLUSTER_MISMATCH", "Wallet and operation must use the same cluster");
        if (account.address !== address || !(account.publicKey instanceof Uint8Array) || !bytesEqual(account.publicKey, key))
          throw new TransactionCompatibilityError("UNEXPECTED_SIGNER", "Wallet account differs from the selected signer");
        if (!account.features.includes(signingFeature))
          throw new TransactionCompatibilityError("WALLET_VERSION_UNSUPPORTED", "Selected account cannot sign transactions");
        return connection;
      }
      const { features } = read();
      const feature = features[signingFeature] as { signTransaction?: unknown } | undefined;
      const method = feature?.signTransaction;
      const requirement = { address, features, operation: "signTransaction" as const, partialSigning, maxWireBytes };
      function current() {
        const connection = read();
        if (connection.features[signingFeature] !== feature || feature?.signTransaction !== method) throw new WalletSessionError("WALLET_CHANGED");
        return connection;
      }
      return { requirement, current };
    });
    function check() {
      for (const member of members) member.current();
      signal.throwIfAborted();
    }
    // A wallet popup can outlive the connection. Ignore its late result.
    async function prompt<T>(request: () => Promise<T>): Promise<T> {
      check();
      let rejectAbort: () => void;
      const aborted = new Promise<never>((_, reject) => {
        rejectAbort = () => reject(signal.reason);
        signal.addEventListener("abort", rejectAbort, { once: true });
      });
      try {
        const result = await Promise.race([request(), aborted]);
        check();
        return result;
      } finally {
        signal.removeEventListener("abort", rejectAbort!);
      }
    }
    return { members, signal, prompt, close };
  } catch (error) {
    close();
    throw error;
  }
}

export type WalletSession = ReturnType<typeof openWalletSession>;
