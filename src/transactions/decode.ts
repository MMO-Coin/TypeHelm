import {
  SOLANA_ERROR__TRANSACTION__VERSION_NUMBER_NOT_SUPPORTED,
  bytesEqual,
  decompileTransactionMessage,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  isAddress,
  isSolanaError,
  type Address,
  type CompiledTransactionMessage,
  type CompiledTransactionMessageWithLifetime,
  type Instruction,
  type ReadonlyUint8Array,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import { TransactionCompatibilityError } from "./errors.js";
import { getTransactionLimits } from "./limits.js";
import type { ReadableTransactionVersion } from "./types.js";

export interface LoadedAddresses {
  readonly writable: readonly Address[];
  readonly readonly: readonly Address[];
}

export interface DecodedTransaction extends Transaction {
  readonly version: ReadableTransactionVersion;
  readonly feePayer: Address;
  readonly signerAddresses: readonly Address[];
  readonly accountKeys: readonly Address[];
  readonly lifetimeToken: CompiledTransactionMessageWithLifetime["lifetimeToken"];
  readonly instructions: readonly Instruction[];
  readonly transactionConfig?: Readonly<V1TransactionConfig>;
}

function invalid(field: string): never {
  throw new TransactionCompatibilityError("INVALID_TRANSACTION_WIRE", "Invalid transaction " + field, { field });
}

function wireBytes(input: ReadonlyUint8Array | string) {
  const max = getTransactionLimits(1).maxWireBytes;
  if (typeof input !== "string" && !(input instanceof Uint8Array)) invalid("bytes");
  if (input.length > (typeof input === "string" ? 4 * Math.ceil(max / 3) : max))
    throw new TransactionCompatibilityError("TRANSACTION_TOO_LARGE", "Transaction exceeds the largest supported wire size", { allowed: max });
  if (typeof input !== "string") return Uint8Array.from(input);
  const bytes = getBase64Encoder().encode(input);
  if (getBase64Decoder().decode(bytes) !== input) invalid("base64");
  return bytes;
}

// RPC flattens all writable lookups first, then all readonly lookups. Reconstruct
// only the referenced entries for Kit, without fetching present-day table state.
function resolveAccounts(compiled: CompiledTransactionMessage, loaded: LoadedAddresses = { writable: [], readonly: [] }) {
  const tables: Record<Address, Address[]> = {};
  const lookups = compiled.version === 0 ? (compiled.addressTableLookups ?? []) : [];
  if (lookups.length && (loaded?.writable == null || loaded?.readonly == null || (loaded.writable.length === 0 && loaded.readonly.length === 0)))
    throw new TransactionCompatibilityError("INVALID_LOOKUP_TABLE", "Missing historical lookup evidence", { field: "loadedAddresses" });
  function badLookup(): never {
    throw new TransactionCompatibilityError("INVALID_LOOKUP_TABLE", "Loaded addresses do not match transaction lookups");
  }
  if (!Array.isArray(loaded?.writable) || !Array.isArray(loaded?.readonly)) badLookup();
  let writable = 0;
  let readonly = 0;
  for (const { lookupTableAddress, writableIndexes, readonlyIndexes } of lookups) {
    if (tables[lookupTableAddress]) badLookup();
    const table = (tables[lookupTableAddress] ??= []);
    if (!writableIndexes.length && !readonlyIndexes.length) badLookup();
    function assign(index: number, address: Address) {
      if (table[index] !== undefined || typeof address !== "string" || !isAddress(address)) badLookup();
      table[index] = address;
    }
    for (const index of writableIndexes) assign(index, loaded.writable[writable++]);
    for (const index of readonlyIndexes) assign(index, loaded.readonly[readonly++]);
  }
  if (writable !== loaded.writable.length || readonly !== loaded.readonly.length) badLookup();
  const keys = [...compiled.staticAccounts, ...loaded.writable, ...loaded.readonly];
  if (keys.length > 256 || new Set(keys).size !== keys.length) invalid("accountKeys");
  return { accountKeys: Object.freeze(keys), addressesByLookupTableAddress: tables };
}

/** Decode a full wire transaction, including unsigned or partially signed input.
 * Signature verification is performed separately by readTransaction. */
export function decodeTransaction(input: ReadonlyUint8Array | string, loadedAddresses?: LoadedAddresses): DecodedTransaction {
  try {
    const bytes = wireBytes(input);
    const tx = getTransactionDecoder().decode(bytes);
    const [compiled, end] = getCompiledTransactionMessageDecoder().read(tx.messageBytes, 0);
    const { version, staticAccounts, header, lifetimeToken } = compiled;
    const { maxWireBytes } = getTransactionLimits(version === "legacy" ? 0 : version);
    if (bytes.length > maxWireBytes)
      throw new TransactionCompatibilityError("TRANSACTION_TOO_LARGE", "Transaction exceeds wire limit", { actual: bytes.length, allowed: maxWireBytes });
    // The transaction and message codecs consume different parts of the envelope.
    // Reject misplaced signatures, noncanonical lengths and unused trailing bytes.
    if (
      (version === 1) !== (bytes[0] === 0x81) ||
      end !== tx.messageBytes.length ||
      !bytesEqual(tx.messageBytes, getCompiledTransactionMessageEncoder().encode(compiled))
    )
      invalid("message");
    if (
      header.numSignerAccounts <= header.numReadonlySignerAccounts ||
      header.numSignerAccounts + header.numReadonlyNonSignerAccounts > staticAccounts.length ||
      Object.keys(tx.signatures).length !== header.numSignerAccounts
    )
      invalid("header");
    if (version === 1 && (compiled.configMask & ~0x1f) !== 0) invalid("configMask");
    const { accountKeys, addressesByLookupTableAddress } = resolveAccounts(compiled, loadedAddresses);
    const message = decompileTransactionMessage(compiled, { addressesByLookupTableAddress });
    for (const ix of message.instructions) {
      if (ix.programAddress === staticAccounts[0] || !staticAccounts.includes(ix.programAddress) || ix.accounts?.some((account) => !account))
        invalid("instruction index");
    }
    return Object.freeze({
      ...tx,
      version,
      feePayer: staticAccounts[0],
      signerAddresses: Object.freeze(staticAccounts.slice(0, header.numSignerAccounts)),
      accountKeys,
      lifetimeToken,
      instructions: message.instructions,
      ...(message.version === 1 ? { transactionConfig: message.config ?? {} } : {}),
    });
  } catch (cause) {
    if (cause instanceof TransactionCompatibilityError) throw cause;
    if (isSolanaError(cause, SOLANA_ERROR__TRANSACTION__VERSION_NUMBER_NOT_SUPPORTED))
      throw new TransactionCompatibilityError(
        "UNSUPPORTED_TRANSACTION_VERSION",
        "Unsupported transaction version",
        { version: cause.context.unsupportedVersion },
        { cause },
      );
    throw new TransactionCompatibilityError("INVALID_TRANSACTION_WIRE", "Cannot decode transaction bytes", {}, { cause });
  }
}
