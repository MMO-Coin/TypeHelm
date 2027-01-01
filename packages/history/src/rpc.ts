import { HistoryError } from "./errors.js";
import { isHash32 } from "./identity.js";
import { resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import { ingestBlock, rpcSlot, type FinalizedBlock } from "./rpcBlock.js";

// Keep the public declarations usable with ES2022 alone.
export interface HistoricalReadOptions {
  readonly abortSignal?: { readonly aborted: boolean };
}

interface Request {
  send(options?: HistoricalReadOptions): Promise<unknown>;
}

/** The read-only subset of a Kit RPC client. */
export interface HistoricalRpc {
  getGenesisHash(): Request;
  getSlot(config: { commitment: "finalized" }): Request;
  getBlock(
    slot: bigint,
    config: {
      commitment: "finalized";
      encoding: "base64";
      transactionDetails: "full";
      rewards: false;
      maxSupportedTransactionVersion: 0 | 1;
    },
  ): Request;
}

export interface HistoricalRpcOptions {
  readonly sourceId: string;
  readonly expectedGenesisHash: string;
  readonly maxSupportedTransactionVersion?: 0 | 1;
  readonly limits?: Partial<VerificationLimits>;
}

interface Observation {
  readonly sourceId: string;
  readonly genesisHash: string;
  readonly finalizedSlot: bigint;
  readonly slot: bigint;
}

export type HistoricalSlot = Observation &
  (
    | { readonly status: "available"; readonly block: FinalizedBlock }
    | { readonly status: "unknown"; readonly reason: "not-finalized" }
    | { readonly status: "unavailable"; readonly reason: "null" | "pruned" | "ambiguous" | "history-unavailable" | "not-ready" }
    | {
        readonly status: "skipped";
        readonly parentSlot: bigint;
        readonly childSlot: bigint;
        readonly childBlockHash: string;
        readonly previousBlockhash: string;
      }
  );

export interface HistoricalRpcReader {
  readSlot(slot: bigint, options?: HistoricalReadOptions): Promise<HistoricalSlot>;
  readRange(startSlot: bigint, endSlotExclusive: bigint, options?: HistoricalReadOptions): AsyncIterableIterator<HistoricalSlot>;
}

type Unavailable = Extract<HistoricalSlot, { status: "unavailable" }>;
type Signal = HistoricalReadOptions["abortSignal"];

// A source label in an imported object cannot authenticate the provider.
const issuers = new WeakMap<HistoricalSlot, HistoricalRpcReader>();
const transports = new WeakMap<HistoricalRpcReader, HistoricalRpc>();
const readerSources = new WeakMap<HistoricalRpcReader, string>();
const networks = new WeakMap<HistoricalRpcReader, string>();
export function readerInfo(reader: HistoricalRpcReader) {
  const sourceId = readerSources.get(reader);
  return sourceId && { sourceId, transport: transports.get(reader)!, genesisHash: networks.get(reader)! };
}
export function readerSource(reader: HistoricalRpcReader) {
  return readerSources.get(reader);
}
export function issuerOf(observation: HistoricalSlot) {
  const reader = issuers.get(observation);
  return reader && { reader, transport: transports.get(reader)! };
}

function checkAbort(signal: Signal) {
  if (signal?.aborted) throw new HistoryError("ABORTED", "Historical read cancelled");
}

async function send(request: () => Request, signal: Signal) {
  checkAbort(signal);
  try {
    return await request().send(signal ? { abortSignal: signal } : {});
  } finally {
    checkAbort(signal);
  }
}

function reasonFor(cause: unknown, slot: bigint, allowed: number): Unavailable["reason"] {
  const rpcError = cause as { code?: unknown; context?: { __code?: unknown } } | null;
  switch (rpcError?.context?.__code ?? rpcError?.code) {
    case -32001:
      return "pruned";
    case -32004:
    case -32011:
    case -32019:
      return "history-unavailable";
    // Both errors can also mean that the provider has a hole in its ledger.
    case -32007:
    case -32009:
      return "ambiguous";
    case -32014:
      return "not-ready";
    case -32015:
      throw new HistoryError("UNSUPPORTED_TRANSACTION_VERSION", "RPC rejected the requested transaction version", { slot, allowed }, { cause });
    default:
      throw cause;
  }
}

function resolveGap(gap: Unavailable, child: FinalizedBlock): HistoricalSlot {
  const { parentSlot, previousBlockhash } = child;
  if (parentSlot === null || previousBlockhash === null || gap.slot <= parentSlot) return gap;
  const { sourceId, genesisHash, finalizedSlot, slot } = gap;
  return Object.freeze({
    sourceId,
    genesisHash,
    finalizedSlot,
    slot,
    status: "skipped",
    parentSlot,
    previousBlockhash,
    childSlot: child.slot,
    childBlockHash: child.blockHash,
  });
}

/** Reads are lazy. Each scan pins its network and finalized tip once. */
export function createHistoricalRpcReader(rpc: HistoricalRpc, options: HistoricalRpcOptions): HistoricalRpcReader {
  const { sourceId, expectedGenesisHash: genesisHash, maxSupportedTransactionVersion = 1 } = options;
  if (!isHash32(genesisHash)) throw new HistoryError("INVALID_RECORD", "Invalid expected genesis hash", { field: "expectedGenesisHash" });
  if (typeof sourceId !== "string" || !/^[!-~]{1,256}$/.test(sourceId)) throw new HistoryError("INVALID_RECORD", "Invalid RPC source", { field: "sourceId" });
  if (maxSupportedTransactionVersion !== 0 && maxSupportedTransactionVersion !== 1)
    throw new HistoryError("UNSUPPORTED_TRANSACTION_VERSION", "Expected transaction version 0 or 1", { field: "maxSupportedTransactionVersion" });
  const limits = resolveVerificationLimits(options.limits);
  const config = Object.freeze({
    commitment: "finalized",
    encoding: "base64",
    transactionDetails: "full",
    rewards: false,
    maxSupportedTransactionVersion,
  } as const);

  function issue(observation: HistoricalSlot) {
    issuers.set(observation, reader);
    return observation;
  }

  async function* readRange(startSlot: bigint, endSlotExclusive: bigint, { abortSignal }: HistoricalReadOptions = {}): AsyncGenerator<HistoricalSlot> {
    if (
      typeof startSlot !== "bigint" ||
      typeof endSlotExclusive !== "bigint" ||
      startSlot < 0n ||
      endSlotExclusive <= startSlot ||
      endSlotExclusive > 1n << 64n
    )
      throw new HistoryError("INVALID_RECORD", "Invalid historical slot range", { field: "range" });
    const actual = await send(() => rpc.getGenesisHash(), abortSignal);
    if (actual !== genesisHash) throw new HistoryError("NETWORK_MISMATCH", "Historical RPC genesis hash mismatch");
    const finalizedSlot = rpcSlot(await send(() => rpc.getSlot({ commitment: "finalized" }), abortSignal), "finalizedSlot");
    const source = { sourceId, genesisHash, finalizedSlot };
    let prior: Pick<FinalizedBlock, "slot" | "blockHash"> | undefined;
    const pending: Unavailable[] = [];
    for (let slot = startSlot; slot < endSlotExclusive && slot <= finalizedSlot; slot++) {
      checkAbort(abortSignal);
      let input: unknown;
      let reason: Unavailable["reason"] = "null";
      try {
        input = await send(() => rpc.getBlock(slot, config), abortSignal);
      } catch (cause) {
        reason = reasonFor(cause, slot, maxSupportedTransactionVersion);
        input = null;
      }
      if (input === null) {
        pending.push(Object.freeze({ ...source, slot, status: "unavailable", reason }));
        // Bound lookahead even when a provider has no history at all.
        if (pending.length >= Math.min(limits.maxIntervals, limits.maxBatchRecords)) {
          for (const gap of pending) {
            checkAbort(abortSignal);
            yield issue(gap);
          }
          pending.length = 0;
        }
        continue;
      }
      const block = ingestBlock(input, slot, maxSupportedTransactionVersion, limits);
      if (
        prior &&
        (block.blockHash === prior.blockHash ||
          block.parentSlot === null ||
          block.parentSlot < prior.slot ||
          (block.parentSlot === prior.slot && block.previousBlockhash !== null && block.previousBlockhash !== prior.blockHash) ||
          (block.parentSlot !== prior.slot && block.previousBlockhash === prior.blockHash))
      )
        throw new HistoryError("CONFLICTING_EVIDENCE", "Inconsistent finalized block link", { slot });
      prior = { slot, blockHash: block.blockHash };
      for (const gap of pending) {
        checkAbort(abortSignal);
        yield issue(resolveGap(gap, block));
      }
      pending.length = 0;
      checkAbort(abortSignal);
      yield issue(Object.freeze({ ...source, slot, status: "available", block }));
    }
    for (const gap of pending) {
      checkAbort(abortSignal);
      yield issue(gap);
    }
    for (let slot = startSlot > finalizedSlot ? startSlot : finalizedSlot + 1n; slot < endSlotExclusive; slot++) {
      checkAbort(abortSignal);
      yield issue(Object.freeze({ ...source, slot, status: "unknown", reason: "not-finalized" }));
    }
  }

  async function readSlot(slot: bigint, options?: HistoricalReadOptions): Promise<HistoricalSlot> {
    if (typeof slot !== "bigint") throw new HistoryError("INVALID_RECORD", "Expected a bigint slot", { field: "slot" });
    for await (const observation of readRange(slot, slot + 1n, options)) return observation;
    throw new HistoryError("MISSING_EVIDENCE", "No historical slot returned", { slot });
  }
  const reader: HistoricalRpcReader = Object.freeze({ readSlot, readRange });
  transports.set(reader, rpc);
  networks.set(reader, genesisHash);
  readerSources.set(reader, sourceId);
  return reader;
}
