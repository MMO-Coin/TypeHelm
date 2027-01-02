import {
  MAX_SUPPORTED_TRANSACTION_VERSION,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION,
  address,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionVersionDecoder,
  isBlockhash,
  isSolanaError,
  type Base64EncodedWireTransaction,
  type GetAccountInfoApi,
  type GetGenesisHashApi,
  type GetSignatureStatusesApi,
  type GetTransactionApi,
  type Rpc,
  type SendTransactionApi,
  type Signature,
  type SimulateTransactionApi,
} from "@solana/kit";
import { TransactionCompatibilityError } from "./errors.js";
import { getTransactionLimits } from "./limits.js";
import type { Capability, RpcOperation, TransactionCapabilities, TransactionVersion, WalletOperation } from "./types.js";

// https://solana.com/upgrades/larger-transaction-sizes
const TX_V1_FEATURE = address("txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL");
const FEATURE_PROGRAM = address("Feature111111111111111111111111111111111111");

export type CapabilityRpc = Rpc<GetGenesisHashApi> &
  Partial<Rpc<GetAccountInfoApi & GetTransactionApi & SimulateTransactionApi & SendTransactionApi & GetSignatureStatusesApi>>;

export interface WalletRequirement {
  /** Wallet Standard features for this signer. Never combine different methods' version lists. */
  readonly features: Readonly<Record<string, unknown>>;
  readonly operation: WalletOperation;
  /** Independently verified by the adapter for co-signing. The version list does not establish this. */
  readonly partialSigning?: boolean;
  readonly maxWireBytes?: number;
}

/** Trusted provider qualification for one endpoint and version. A Kit RPC proxy can
 * expose methods the remote node does not support. Never infer these flags from getVersion. */
export interface RpcCapabilityEvidence {
  readonly rpc: CapabilityRpc;
  readonly genesisHash: string;
  readonly version: TransactionVersion;
  readonly operations: Readonly<Partial<Record<RpcOperation, boolean>>>;
  readonly maxWireBytes?: number;
}

export interface CapabilityOptions {
  readonly expectedGenesisHash: string;
  readonly version?: TransactionVersion;
  readonly maxWireBytes?: number;
  readonly wallets?: readonly WalletRequirement[];
  readonly rpcEvidence?: RpcCapabilityEvidence;
  /** Optional known finalized transaction of the requested version on this cluster. */
  readonly historyProbe?: { readonly signature: Signature; readonly slot: bigint };
  /** Optional, already serialized, unsigned test transaction suitable for disclosure to this RPC. */
  readonly simulationProbe?: Base64EncodedWireTransaction;
  readonly abortSignal?: AbortSignal;
}

function capability(value: unknown): Capability {
  return value === true ? "supported" : value === false ? "unsupported" : "unknown";
}

export function walletSupport(wallet: WalletRequirement, version: TransactionVersion, multiple: boolean): Capability {
  const method = wallet.operation;
  if (method !== "signTransaction" && method !== "signAndSendTransaction") return "unsupported";
  const feature = wallet.features?.["solana:" + method];
  if (!feature || typeof feature !== "object" || typeof (feature as Record<string, unknown>)[method] !== "function") return "unsupported";
  const versions = (feature as { supportedTransactionVersions?: unknown }).supportedTransactionVersions;
  if (!Array.isArray(versions)) return "unknown";
  if (!versions.includes(version)) return "unsupported";
  if (!multiple) return "supported";
  return method === "signTransaction" ? capability(wallet.partialSigning) : "unsupported";
}

async function v1Activation(rpc: CapabilityRpc, abortSignal?: AbortSignal): Promise<Capability> {
  if (typeof rpc.getAccountInfo !== "function") return "unknown";
  const { context, value } = await rpc.getAccountInfo(TX_V1_FEATURE, { commitment: "finalized", encoding: "base64" }).send({ abortSignal });
  abortSignal?.throwIfAborted();
  if (typeof context?.slot !== "bigint" || context.slot < 0n) return "unknown";
  if (value === null) return "unsupported";
  if (value?.owner !== FEATURE_PROGRAM || value.executable !== false || !Array.isArray(value.data) || value.data[1] !== "base64") return "unknown";
  // Feature::activated_at is Option<u64> in a nine-byte account. None is pending.
  const encoded = value.data[0];
  if (typeof encoded !== "string" || !/^[A-Za-z0-9+/]{12}$/.test(encoded)) return "unknown";
  const bytes = getBase64Encoder().encode(encoded);
  if (bytes[0] === 0) return "unsupported";
  if (bytes[0] !== 1) return "unknown";
  return capability(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(1, true) <= context.slot);
}

async function probeHistory(
  rpc: CapabilityRpc,
  version: TransactionVersion,
  { signature, slot }: NonNullable<CapabilityOptions["historyProbe"]>,
  abortSignal?: AbortSignal,
): Promise<Pick<TransactionCapabilities["rpc"], "read" | "confirm">> {
  if (!rpc.getTransaction) return { read: "unsupported", confirm: "unknown" };
  try {
    const tx = await rpc
      .getTransaction(signature, { commitment: "finalized", encoding: "json", maxSupportedTransactionVersion: version })
      .send({ abortSignal });
    abortSignal?.throwIfAborted();
    // Pruned history cannot establish whether an endpoint understands this format.
    if (!tx) return { read: "unknown", confirm: "unknown" };
    if (tx.version !== version || tx.slot !== slot || tx.transaction?.signatures?.[0] !== signature) return { read: "unsupported", confirm: "unknown" };
  } catch (error) {
    abortSignal?.throwIfAborted();
    if (isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION)) return { read: "unsupported", confirm: "unknown" };
    throw error;
  }
  if (!rpc.getSignatureStatuses) return { read: "supported", confirm: "unsupported" };
  const { context, value } = await rpc.getSignatureStatuses([signature], { searchTransactionHistory: true }).send({ abortSignal });
  abortSignal?.throwIfAborted();
  const confirmed =
    typeof context?.slot === "bigint" && context.slot >= slot && value?.length === 1 && value[0]?.slot === slot && value[0].confirmationStatus === "finalized";
  return { read: "supported", confirm: confirmed ? "supported" : "unknown" };
}

async function probeSimulation(
  rpc: CapabilityRpc,
  version: TransactionVersion,
  wire: Base64EncodedWireTransaction,
  maxWireBytes: number,
  abortSignal?: AbortSignal,
): Promise<Capability> {
  if (typeof rpc.simulateTransaction !== "function") return "unsupported";
  // Never forward signed bytes or a probe for another format to a provider.
  try {
    if (wire.length > Math.ceil(maxWireBytes / 3) * 4) return "unknown";
    const bytes = getBase64Encoder().encode(wire);
    if (bytes.length > maxWireBytes) return "unknown";
    const tx = getTransactionDecoder().decode(bytes);
    if (getTransactionVersionDecoder().decode(tx.messageBytes) !== version || Object.values(tx.signatures).some((s) => s !== null)) return "unknown";
  } catch {
    return "unknown";
  }
  try {
    const { value } = await rpc.simulateTransaction(wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true }).send({ abortSignal });
    abortSignal?.throwIfAborted();
    if (value?.err !== null || typeof value.unitsConsumed !== "bigint" || value.unitsConsumed < 0n) return "unknown";
    const loaded = value.loadedAccountsDataSize;
    if (version === 1 && (typeof loaded !== "number" || !Number.isSafeInteger(loaded) || loaded <= 0)) return "unknown";
    return "supported";
  } catch (error) {
    abortSignal?.throwIfAborted();
    if (isSolanaError(error, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION)) return "unsupported";
    throw error;
  }
}

export async function checkTransactionCluster(
  rpc: Rpc<GetGenesisHashApi>,
  expectedGenesisHash: string,
  version: TransactionVersion,
  abortSignal?: AbortSignal,
) {
  if (typeof expectedGenesisHash !== "string" || !isBlockhash(expectedGenesisHash))
    throw new TransactionCompatibilityError("CLUSTER_MISMATCH", "Expected a valid genesis hash", { version });
  if (typeof rpc.getGenesisHash !== "function")
    throw new TransactionCompatibilityError("RPC_VERSION_UNSUPPORTED", "RPC cannot identify the cluster", { version, field: "getGenesisHash" });
  const genesisHash = await rpc.getGenesisHash().send({ abortSignal });
  abortSignal?.throwIfAborted();
  if (genesisHash !== expectedGenesisHash)
    throw new TransactionCompatibilityError("CLUSTER_MISMATCH", "Unexpected RPC genesis hash", { version, actual: genesisHash, allowed: expectedGenesisHash });
  return genesisHash;
}

/** Read-only inspection. Never invokes wallet methods or broadcasts a transaction. */
export async function inspectTransactionCapabilities(rpc: CapabilityRpc, options: CapabilityOptions): Promise<TransactionCapabilities> {
  const { expectedGenesisHash, version = 0, abortSignal, wallets = [], rpcEvidence } = options;
  abortSignal?.throwIfAborted();
  const base = getTransactionLimits(version, options.maxWireBytes);
  const genesisHash = await checkTransactionCluster(rpc, expectedGenesisHash, version, abortSignal);
  const evidence = rpcEvidence?.rpc === rpc && rpcEvidence.genesisHash === genesisHash && rpcEvidence.version === version ? rpcEvidence : undefined;
  function support(operation: RpcOperation, method: unknown): Capability {
    return typeof method === "function" ? capability(evidence?.operations[operation]) : "unsupported";
  }
  let maxWireBytes = base.maxWireBytes;
  for (const limit of [evidence?.maxWireBytes, ...wallets.map((wallet) => wallet.maxWireBytes)]) {
    if (limit === undefined) continue;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TransactionCompatibilityError("INVALID_TRANSACTION_LIMIT", "Invalid provider limit", { version, field: "maxWireBytes", actual: limit });
    maxWireBytes = Math.min(maxWireBytes, limit);
  }
  const cluster = version === 0 ? "supported" : await v1Activation(rpc, abortSignal);
  const history = options.historyProbe && (await probeHistory(rpc, version, options.historyProbe, abortSignal));
  const simulate =
    options.simulationProbe !== undefined && cluster === "supported"
      ? await probeSimulation(rpc, version, options.simulationProbe, maxWireBytes, abortSignal)
      : support("simulate", rpc.simulateTransaction);
  return Object.freeze({
    version,
    genesisHash,
    limits: getTransactionLimits(version, maxWireBytes),
    sdk: capability(version <= MAX_SUPPORTED_TRANSACTION_VERSION),
    cluster,
    rpc: Object.freeze({
      read: history?.read ?? support("read", rpc.getTransaction),
      simulate,
      submit: support("submit", rpc.sendTransaction),
      confirm: history?.confirm ?? support("confirm", rpc.getSignatureStatuses),
    }),
    wallets: Object.freeze(wallets.map((wallet) => walletSupport(wallet, version, wallets.length > 1))),
  });
}

/** Require evidence for exactly the operations the caller intends to use. */
export function assertTransactionCapabilities(report: TransactionCapabilities, operation: RpcOperation | "sign" | "execute"): void {
  const { version, cluster, sdk, wallets } = report;
  if (sdk !== "supported") throw new TransactionCompatibilityError("UNSUPPORTED_TRANSACTION_VERSION", "SDK does not support this version", { version });
  if (cluster !== "supported")
    throw new TransactionCompatibilityError("CLUSTER_VERSION_UNSUPPORTED", "Cluster activation is " + cluster, { version, actual: cluster });
  if (operation === "sign" || operation === "execute") {
    if (!wallets.length) throw new TransactionCompatibilityError("MISSING_REQUIRED_SIGNER", "No wallet supplied", { version });
    for (const [walletIndex, actual] of wallets.entries()) {
      if (actual !== "supported")
        throw new TransactionCompatibilityError("WALLET_VERSION_UNSUPPORTED", "Wallet support is " + actual, { version, walletIndex, actual });
    }
  }
  if (operation === "sign") return;
  const required: RpcOperation[] = operation === "execute" ? ["simulate", "submit", "confirm"] : [operation];
  for (const field of required) {
    const actual = report.rpc[field];
    if (actual !== "supported")
      throw new TransactionCompatibilityError("RPC_VERSION_UNSUPPORTED", "RPC " + field + " support is " + actual, { version, field, actual });
  }
}
