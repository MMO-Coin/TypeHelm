import { sha256 } from "./digest.js";
import { HistoryError } from "./errors.js";
import { assertWithinLimit, resolveVerificationLimits, type VerificationLimits } from "./limits.js";
import { readerInfo, type HistoricalReadOptions, type HistoricalRpcReader, type HistoricalSlot } from "./rpc.js";
import { blockWireSize, type FinalizedBlock } from "./rpcBlock.js";

export interface ProviderSetOptions {
  readonly minIndependentSources?: number;
  readonly limits?: Partial<VerificationLimits>;
}
export interface HistoricalProviderSet {
  readonly minIndependentSources: number;
  readonly size: number;
  /** Supply the returned array intact to the verifier, including on replay. */
  readSlot(slot: bigint, options?: HistoricalReadOptions & { readonly endSlotExclusive?: bigint }): Promise<readonly HistoricalSlot[]>;
}

interface Member {
  readonly sourceId: string;
  readonly group: string;
  readonly reader: HistoricalRpcReader;
}
interface Response {
  readonly member: Member;
  readonly observation?: HistoricalSlot;
  readonly transactionsHash?: string;
}
const sets = new WeakMap<HistoricalProviderSet, { members: readonly Member[]; genesisHash: string }>();
const snapshots = new WeakMap<readonly HistoricalSlot[], { set: HistoricalProviderSet; slot: bigint; responses: readonly Response[] }>();

function invalid(message: string): never {
  throw new HistoryError("INVALID_POLICY", message);
}

export function providerContext(set: HistoricalProviderSet) {
  const config = sets.get(set) ?? invalid("Unknown historical provider set");
  return ["THCP/providers/1", set.minIndependentSources, config.genesisHash, config.members.map((m) => [m.sourceId, m.group])];
}

export function checkProviderNetwork(set: HistoricalProviderSet, genesisHash: string) {
  const config = sets.get(set) ?? invalid("Unknown historical provider set");
  if (config.genesisHash !== genesisHash) throw new HistoryError("NETWORK_MISMATCH", "Provider set targets another network");
}

export function checkedReader(reader: HistoricalRpcReader, group: string) {
  const info = readerInfo(reader);
  if (!info || typeof group !== "string" || !/^[!-~]{1,256}$/.test(group)) invalid("Expected a historical RPC reader and a valid operator group");
  return info;
}

export function providerResponses(set: HistoricalProviderSet, slot: bigint, genesisHash: string, observations: readonly HistoricalSlot[]) {
  checkProviderNetwork(set, genesisHash);
  const snapshot = snapshots.get(observations);
  if (!snapshot || snapshot.set !== set || snapshot.slot !== slot)
    throw new HistoryError("MISSING_EVIDENCE", "Expected the complete provider response for this slot", { slot });
  return snapshot.responses;
}

// Fingerprint the ordered transaction vector once per block. Provider JSON
// formatting, optional metadata and the moving finalized tip are excluded.
async function transactionHash(block: FinalizedBlock, limits: VerificationLimits) {
  const length = blockWireSize(block) + 4 * block.transactions.length;
  assertWithinLimit("maxInFlightBytes", length, limits);
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  let at = 0;
  for (const tx of block.transactions) {
    const wire = tx.transactionBytes;
    view.setUint32(at, wire.length, true);
    bytes.set(wire, at + 4);
    at += 4 + wire.length;
  }
  return sha256(bytes);
}

/** Snapshot the host trust map, then collect every response in stable source order. */
export function createHistoricalProviderSet(readers: ReadonlyMap<HistoricalRpcReader, string>, options: ProviderSetOptions = {}): HistoricalProviderSet {
  const { minIndependentSources = 2 } = options;
  if (!Number.isInteger(minIndependentSources) || minIndependentSources < 2 || minIndependentSources > 8) invalid("Expected 2 to 8 independent sources");
  const limits = resolveVerificationLimits(options.limits);
  const ids = new Set<string>(),
    transports = new Set<object>();
  const members: Member[] = [];
  let network: string | undefined;
  for (const [reader, group] of readers) {
    if (members.length === 8) throw new HistoryError("LIMIT_EXCEEDED", "At most eight historical providers are supported", { allowed: 8 });
    const { sourceId, transport, genesisHash } = checkedReader(reader, group);
    if (network !== undefined && genesisHash !== network) throw new HistoryError("NETWORK_MISMATCH", "Provider networks differ");
    network = genesisHash;
    if (ids.has(sourceId) || transports.has(transport)) invalid("Each reader must have a unique source ID and transport");
    ids.add(sourceId);
    transports.add(transport);
    members.push({ sourceId, group, reader });
  }
  if (!network) invalid("Expected at least one historical provider");
  members.sort((a, b) => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0));

  async function readSlot(slot: bigint, { abortSignal, endSlotExclusive }: HistoricalReadOptions & { readonly endSlotExclusive?: bigint } = {}) {
    const limit = 1n << 64n;
    if (
      typeof slot !== "bigint" ||
      slot < 0n ||
      slot >= limit ||
      (endSlotExclusive !== undefined && (typeof endSlotExclusive !== "bigint" || endSlotExclusive <= slot || endSlotExclusive > limit))
    )
      throw new HistoryError("INVALID_RECORD", "Invalid provider slot");
    const check = () => {
      if (abortSignal?.aborted) throw new HistoryError("ABORTED", "Provider read cancelled");
    };
    async function read(member: Member): Promise<Response> {
      try {
        // A null block alone is inconclusive. An adjacent finalized child
        // can prove a skip when the host allows that slot in the window.
        const end = endSlotExclusive !== undefined && slot + 1n < endSlotExclusive ? slot + 2n : slot + 1n;
        for await (const observation of member.reader.readRange(slot, end, abortSignal ? { abortSignal } : {})) {
          if (observation.status === "available") return { member, observation, transactionsHash: await transactionHash(observation.block, limits) };
          return { member, observation };
        }
        throw new HistoryError("MISSING_EVIDENCE", "Missing provider observation", { slot });
      } catch (error) {
        if (error instanceof HistoryError && error.code === "PROVIDER_UNAVAILABLE") return { member };
        throw error;
      }
    }
    const responses: Response[] = [];
    let retained = 0;
    for (let i = 0; i < members.length; i += limits.maxConcurrency) {
      check();
      const group = await Promise.allSettled(members.slice(i, i + limits.maxConcurrency).map(read));
      check();
      for (const result of group) {
        if (result.status === "rejected") throw result.reason;
        const { observation } = result.value;
        if (observation?.status === "available") {
          retained += blockWireSize(observation.block);
          assertWithinLimit("maxInFlightBytes", retained, limits);
        }
        responses.push(result.value);
      }
    }
    const observations = Object.freeze(responses.flatMap((row) => (row.observation ? [row.observation] : [])));
    if (!observations.length) throw new HistoryError("PROVIDER_UNAVAILABLE", "No historical provider responded", { slot });
    snapshots.set(observations, { set, slot, responses });
    return observations;
  }
  const set: HistoricalProviderSet = Object.freeze({ size: members.length, minIndependentSources, readSlot });
  sets.set(set, { members, genesisHash: network });
  return set;
}
