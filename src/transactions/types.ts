import type { Address, Blockhash, Commitment, Instruction, Signature, TransactionMessageBytes, TransactionSigner } from "@solana/kit";

/** Versions understood by the compatibility checks. No implicit upgrade or downgrade. */
export type TransactionVersion = 0 | 1;
export type ReadableTransactionVersion = "legacy" | TransactionVersion;
export type Capability = "supported" | "unsupported" | "unknown";
export type RpcOperation = "read" | "simulate" | "submit" | "confirm";
export type WalletOperation = "signTransaction" | "signAndSendTransaction";

export interface TransactionLimits {
  readonly version: TransactionVersion;
  readonly maxWireBytes: number;
  readonly maxAccounts: number;
  readonly maxSignatures: number;
  readonly maxInstructions: number;
  readonly maxAccountsPerInstruction: number;
  readonly maxComputeUnits: number;
  readonly maxLoadedAccountsDataBytes: number;
  readonly defaultHeapBytes: number;
  readonly maxHeapBytes: number;
  readonly addressLookupTables: boolean;
}

export interface TransactionCapabilities {
  readonly version: TransactionVersion;
  readonly genesisHash: string;
  readonly limits: TransactionLimits;
  /** Kit codec availability alone says nothing about the cluster or the provider. */
  readonly sdk: Capability;
  readonly cluster: Capability;
  readonly rpc: Readonly<Record<RpcOperation, Capability>>;
  /** One result per required wallet, in caller order, including any separate sponsor. */
  readonly wallets: readonly Capability[];
}

export type TransactionRequest = Readonly<{
  feePayer: Address | TransactionSigner;
  instructions: readonly Instruction[];
  commitment?: Commitment;
  maxWireBytes?: number;
  maxTransactionFeeLamports?: bigint;
}> &
  (
    | { readonly version?: 0; readonly lookupTables?: readonly Address[]; readonly microLamportsPerCU?: bigint; readonly priorityFeeLamports?: never }
    | { readonly version: 1; readonly lookupTables?: never; readonly microLamportsPerCU?: never; readonly priorityFeeLamports?: bigint }
  );

export interface TransactionUsage {
  readonly wireBytes: number;
  readonly accountCount: number;
  readonly signatureCount: number;
  readonly instructionCount: number;
}

export interface TransactionSizeReport extends TransactionUsage {
  readonly version: TransactionVersion;
  readonly maxWireBytes: number;
  readonly remainingBytes: number;
  readonly signatureBytes: number;
  readonly staticAddressBytes: number;
  readonly lookupBytes: number;
  readonly instructionBytes: number;
  readonly configBytes: number;
  readonly envelopeBytes: number;
}

export type TransactionResourcePlan = Readonly<{
  computeUnitLimit: number;
  heapBytes?: number;
  priorityFeeLamports: bigint;
}> &
  (
    | { readonly version: 0; readonly microLamportsPerCU: bigint; readonly loadedAccountsDataSizeLimit?: number }
    | { readonly version: 1; readonly microLamportsPerCU?: never; readonly loadedAccountsDataSizeLimit: number }
  );

/** Data contracts only. Preparing, signing and submitting messages are separate operations. */
export type PreparedTransactionPlan = {
  readonly genesisHash: string;
  readonly messageBytes: TransactionMessageBytes;
  readonly feePayer: Address;
  readonly signerAddresses: readonly Address[];
  readonly blockhash: Blockhash;
  readonly lastValidBlockHeight: bigint;
  readonly transactionFeeLamports: bigint | null;
} & {
  [V in TransactionVersion]: {
    readonly version: V;
    readonly resources: Extract<TransactionResourcePlan, { version: V }>;
    readonly size: TransactionSizeReport & { readonly version: V };
  };
}[TransactionVersion];

export interface TransactionReceipt {
  readonly version: TransactionVersion;
  readonly signature: Signature;
  readonly slot: bigint;
  readonly commitment: Commitment;
}

export interface TransactionReadResult {
  readonly version: ReadableTransactionVersion;
  readonly signature: Signature;
  readonly slot: bigint;
  readonly accountKeys: readonly Address[];
  readonly messageBytes: TransactionMessageBytes;
  readonly err: unknown;
}

/** Opt in through withInstructionPolicy. A channel also works with a constrained layout. */
export type TransactionInstructionPolicy = Readonly<
  {
    requirePriorityFee?: boolean;
  } & ({ kind: "standard" | "isolated" | "fixed-layout" | "external-budget"; protectedChannel?: string } | { kind: "protected"; protectedChannel: string })
>;
