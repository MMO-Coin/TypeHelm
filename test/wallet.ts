import { getAddressEncoder, getTransactionDecoder, getTransactionEncoder, signBytes, type KeyPairSigner } from "@solana/kit";
import { vi } from "vitest";
import type { ExecutionWallet, WalletAccount, WalletConnection, WalletReview } from "../src/execution/wallet/types.js";
import { refund } from "./fixtures/production/operations.js";

export const chain = "solana:localnet" as const;
export const effects = { tokenAmounts: [], expectedBalanceChanges: [], minimumOutput: null };

export async function signPacket(signer: KeyPairSigner, transaction: Uint8Array) {
  const tx = getTransactionDecoder().decode(transaction);
  const signature = await signBytes(signer.keyPair.privateKey, tx.messageBytes);
  return Uint8Array.from(getTransactionEncoder().encode({ ...tx, signatures: { ...tx.signatures, [signer.address]: signature } }));
}

export function walletFixture(signer: KeyPairSigner, versions: number[] | undefined = [0, 1]) {
  const address = signer.address;
  const account = {
    address,
    publicKey: Uint8Array.from(getAddressEncoder().encode(address)),
    chains: [chain],
    features: ["solana:signTransaction"],
  };
  const signTransaction = vi.fn(async (input: { account: WalletAccount; chain: string; transaction: Uint8Array }) => [
    { signedTransaction: await signPacket(signer, input.transaction) },
  ]);
  const signAndSendTransaction = vi.fn();
  const feature = { version: "1.0.0", supportedTransactionVersions: versions as number[] | undefined, signTransaction };
  const features = {
    "solana:signTransaction": feature,
    "solana:signAndSendTransaction": { version: "1.0.0", supportedTransactionVersions: [0, 1], signAndSendTransaction },
  };
  const connection: WalletConnection = { account, features, chain, genesisHash: refund.genesisHash };
  const listeners = new Set<() => void>();
  const wallet: ExecutionWallet = {
    address,
    current: () => connection,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const approve = vi.fn(async (_review: WalletReview) => true);
  const invalidate = () => listeners.forEach((fn) => fn());
  return {
    wallet,
    connection,
    account,
    feature,
    approve,
    signTransaction,
    signAndSendTransaction,
    listeners,
    invalidate,
    ui: { chain, wallets: [wallet], effects, approve },
    requirement: { features, operation: "signTransaction" as const },
  };
}
