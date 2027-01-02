import {
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  isSignature,
  isSolanaError,
  verifySignature,
  type Address,
  type GetGenesisHashApi,
  type GetTransactionApi,
  type GetTransactionApiResponseBase64,
  type Rpc,
  type Signature,
} from "@solana/kit";
import { checkTransactionCluster } from "./capabilities.js";
import { decodeTransaction, type DecodedTransaction } from "./decode.js";
import { TransactionCompatibilityError } from "./errors.js";
import { getTransactionLimits } from "./limits.js";
import type { TransactionReadResult, TransactionVersion } from "./types.js";

export type TransactionReadRpc = Rpc<GetGenesisHashApi & GetTransactionApi>;
export interface TransactionReadOptions {
  readonly expectedGenesisHash: string;
  readonly commitment?: "confirmed" | "finalized";
  /** Defaults to 1 for this reader. Use 0 for legacy and v0 only. */
  readonly maxSupportedTransactionVersion?: TransactionVersion;
  readonly abortSignal?: AbortSignal;
}

export interface HistoricalTransaction extends TransactionReadResult, DecodedTransaction {
  /** RPC execution metadata is not signed. With null metadata err is undefined. */
  readonly meta: GetTransactionApiResponseBase64<TransactionVersion | void>["meta"];
}

async function verifySignatures(decoded: DecodedTransaction, signature: Signature) {
  try {
    if (getSignatureFromTransaction(decoded) !== signature) throw new Error("Unexpected transaction signature");
    for (const address of decoded.signerAddresses) {
      const bytes = decoded.signatures[address];
      if (!bytes || !(await verifySignature(await getPublicKeyFromAddress(address), bytes, decoded.messageBytes)))
        throw new Error("Missing or invalid signature for " + address);
    }
  } catch (cause) {
    throw new TransactionCompatibilityError("INVALID_SIGNATURE", "Transaction signature check failed", { signature }, { cause });
  }
}

/** Read a historical transaction without checking today's feature activation.
 * A null result means the RPC returned no transaction at this commitment. */
export async function readTransaction(rpc: TransactionReadRpc, signature: Signature, options: TransactionReadOptions): Promise<HistoricalTransaction | null> {
  const { expectedGenesisHash, commitment = "confirmed", maxSupportedTransactionVersion = 1, abortSignal } = options;
  abortSignal?.throwIfAborted();
  getTransactionLimits(maxSupportedTransactionVersion);
  if (typeof signature !== "string" || !isSignature(signature)) throw new TransactionCompatibilityError("INVALID_SIGNATURE", "Invalid transaction signature");
  if (commitment !== "confirmed" && commitment !== "finalized")
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIMIT", "Expected confirmed or finalized commitment", { field: "commitment" });
  await checkTransactionCluster(rpc, expectedGenesisHash, maxSupportedTransactionVersion, abortSignal);
  if (typeof rpc.getTransaction !== "function")
    throw new TransactionCompatibilityError("RPC_VERSION_UNSUPPORTED", "RPC cannot read transactions", { field: "getTransaction" });
  let response;
  try {
    response = await rpc.getTransaction(signature, { commitment, encoding: "base64", maxSupportedTransactionVersion }).send({ abortSignal });
  } catch (cause) {
    abortSignal?.throwIfAborted();
    if (isSolanaError(cause, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION))
      throw new TransactionCompatibilityError(
        "RPC_VERSION_UNSUPPORTED",
        "RPC rejected transaction version",
        { signature, allowed: maxSupportedTransactionVersion },
        { cause },
      );
    throw cause;
  }
  abortSignal?.throwIfAborted();
  if (response === null) return null;
  function invalid(field: string): never {
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_RESPONSE", "Invalid getTransaction " + field, { signature, field });
  }
  if (typeof response?.slot !== "bigint" || response.slot < 0n) invalid("slot");
  const { transaction, meta, slot, version } = response;
  if (!Array.isArray(transaction) || transaction.length !== 2 || transaction[1] !== "base64" || typeof transaction[0] !== "string") invalid("transaction");
  if (meta !== null && (typeof meta !== "object" || meta.err === undefined)) invalid("meta");
  if (typeof version === "number" && version > maxSupportedTransactionVersion)
    throw new TransactionCompatibilityError("UNSUPPORTED_TRANSACTION_VERSION", "Transaction exceeds requested version", {
      signature,
      version,
      allowed: maxSupportedTransactionVersion,
    });
  const decoded = decodeTransaction(transaction[0], meta?.loadedAddresses);
  if (version !== decoded.version && !(version === undefined && decoded.version === "legacy")) invalid("version");
  await verifySignatures(decoded, signature);
  abortSignal?.throwIfAborted();
  return Object.freeze({ ...decoded, signature, slot, meta, err: meta?.err });
}

/** Match an authenticated historical packet to the expected execution scope.
 * A null result (including absent metadata) cannot establish an outcome. */
export function matchHistoricalPacket(
  tx: HistoricalTransaction,
  expected: { version: TransactionVersion; programAddress: Address; blockhash: string; verificationSlot: bigint },
) {
  if (
    tx.version !== expected.version ||
    tx.lifetimeToken !== expected.blockhash ||
    tx.slot < expected.verificationSlot ||
    !tx.instructions.some((ix) => ix.programAddress === expected.programAddress)
  )
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_RESPONSE", "Historical packet differs from execution scope", { signature: tx.signature });
  if (tx.meta === null) return null;
  const err = tx.err;
  if (err === null) return "succeeded";
  if ((typeof err === "string" && err.length > 0) || (err && typeof err === "object" && !Array.isArray(err) && Object.keys(err).length === 1)) return "failed";
  throw new TransactionCompatibilityError("INVALID_TRANSACTION_RESPONSE", "Malformed historical outcome", { signature: tx.signature });
}

/** Missing historical keys may become available from an archival provider. */
export function missingLookupEvidence(error: unknown) {
  return error instanceof TransactionCompatibilityError && error.code === "INVALID_LOOKUP_TABLE" && error.details.field === "loadedAddresses";
}
