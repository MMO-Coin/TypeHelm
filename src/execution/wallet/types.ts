import type { Address, KeyPairSigner } from "@solana/kit";
import type { TransactionReview } from "../transaction-review.js";

export type WalletChain = `solana:${string}`;

export interface WalletAccount {
  readonly address: string;
  readonly publicKey: Uint8Array;
  readonly chains: readonly string[];
  readonly features: readonly string[];
}

export interface WalletConnection {
  readonly account: WalletAccount;
  readonly features: Readonly<Record<string, unknown>>;
  readonly chain: WalletChain;
  readonly genesisHash: string;
}

export interface ExecutionWallet {
  readonly address: Address;
  readonly partialSigning?: boolean;
  readonly maxWireBytes?: number;
  current(): WalletConnection | null;
  /** Notify on disconnect, account, provider, feature or cluster changes, even if later reversed. */
  subscribe(invalidate: () => void): () => void;
}

export interface WalletAmount {
  /** null denotes native SOL in lamports. Otherwise use raw token units. */
  readonly mint: Address | null;
  readonly amount: bigint;
}

export interface WalletEffects {
  readonly tokenAmounts: readonly WalletAmount[];
  readonly expectedBalanceChanges: readonly (WalletAmount & { readonly account: Address })[];
  readonly minimumOutput: WalletAmount | null;
}

export interface WalletReview extends TransactionReview, WalletEffects {
  readonly chain: WalletChain;
  readonly programAddresses: readonly Address[];
  readonly accounts: readonly { readonly address: Address; readonly signer: boolean; readonly writable: boolean }[];
  readonly networkFeeLamports: bigint;
  readonly remaining: {
    readonly networkFeeLamports: bigint;
    readonly priorityFeeLamports: bigint;
    readonly rentLamports: bigint;
    readonly tipLamports: bigint;
    readonly transactions: number;
  };
}

export interface WalletExecutionOptions {
  readonly chain: WalletChain;
  readonly wallets: readonly ExecutionWallet[];
  readonly coSigners?: readonly KeyPairSigner[];
  readonly effects: WalletEffects;
  approve(review: WalletReview, signal: AbortSignal): Promise<boolean>;
}
