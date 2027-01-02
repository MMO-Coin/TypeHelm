import {
  type Address,
  type Commitment,
  type GetMultipleAccountsApi,
  type Instruction,
  type Rpc,
  getAddressDecoder,
  getBase64Encoder,
  isSignerRole,
} from "@solana/kit";

export const LOOKUP_PROGRAM = "AddressLookupTab1e1111111111111111111111111";
export const HEADER_BYTES = 56;
const MAX_SLOT = (1n << 64n) - 1n;

export interface LookupSnapshot {
  slot: bigint;
  tables: { address: Address; keys: Address[] }[];
}

export function decodeLookupTable(data: Uint8Array, slot: bigint) {
  const count = (data.length - HEADER_BYTES) / 32;
  if (!Number.isInteger(count) || count < 0 || count > 256) throw new Error("Invalid lookup table length");
  const header = new DataView(data.buffer, data.byteOffset, HEADER_BYTES);
  if (header.getUint32(0, true) !== 1 || header.getUint8(21) > 1) throw new Error("Invalid lookup table state");
  const deactivation = header.getBigUint64(4, true);
  const extended = header.getBigUint64(12, true);
  const start = header.getUint8(20);
  if (extended > slot || start > count) throw new Error("Invalid lookup table extension slot or index");
  const decoder = getAddressDecoder();
  const keys = Array.from({ length: count }, (_, i) => decoder.decode(data, HEADER_BYTES + i * 32));
  return {
    authority: header.getUint8(21) ? decoder.decode(data, 22) : null,
    deactivation: deactivation === MAX_SLOT ? null : deactivation,
    keys,
    active: extended === slot ? keys.slice(0, start) : keys,
  };
}

function activeKeys(state: ReturnType<typeof decodeLookupTable>) {
  if (state.deactivation !== null) throw new Error("Lookup table is deactivating or deactivated");
  return state.active;
}

/** The runtime hides entries appended in the current slot. */
export function activeLookupKeys(data: Uint8Array, slot: bigint): Address[] {
  return activeKeys(decodeLookupTable(data, slot));
}

export async function loadLookupTables(
  rpc: Partial<Rpc<GetMultipleAccountsApi>>,
  addresses: readonly Address[] | undefined,
  commitment: Commitment,
  abortSignal?: AbortSignal,
  minContextSlot?: bigint,
): Promise<LookupSnapshot | undefined> {
  if (!addresses?.length) return;
  const { slot, tables } = await readLookupStates(rpc, addresses, commitment, abortSignal, minContextSlot);
  return { slot, tables: tables.map((t) => ({ address: t.address, keys: activeKeys(t) })) };
}

export async function readLookupStates(
  rpc: Partial<Rpc<GetMultipleAccountsApi>>,
  addresses: readonly Address[],
  commitment: Commitment,
  abortSignal?: AbortSignal,
  minContextSlot?: bigint,
) {
  const ids = [...new Set(addresses)];
  if (ids.length > 100) throw new RangeError("At most 100 lookup tables can be fetched together");
  if (typeof rpc.getMultipleAccounts !== "function") throw new Error("RPC does not support getMultipleAccounts");
  const { context, value } = await rpc
    .getMultipleAccounts(ids, { encoding: "base64", commitment, ...(minContextSlot !== undefined && { minContextSlot }) })
    .send({ abortSignal });
  abortSignal?.throwIfAborted();
  if (typeof context.slot !== "bigint" || context.slot < (minContextSlot ?? 0n) || value.length !== ids.length)
    throw new Error("Invalid lookup table RPC response");
  const tables = value.map((account, i) => {
    if (!account || account.owner !== LOOKUP_PROGRAM || account.executable || account.data[1] !== "base64")
      throw new Error("Missing or invalid lookup table account " + ids[i]);
    const data = Uint8Array.from(getBase64Encoder().encode(account.data[0]));
    return { address: ids[i]!, balance: account.lamports, ...decodeLookupTable(data, context.slot) };
  });
  return { slot: context.slot, tables };
}

export function lookupCandidates(payer: Address, instructions: readonly Instruction[]) {
  const fixed = new Set<string>([payer, "ComputeBudget111111111111111111111111111111"]);
  const eligible = new Set<Address>();
  for (const ix of instructions) {
    fixed.add(ix.programAddress);
    for (const a of ix.accounts ?? []) {
      if ("lookupTableAddress" in a || "addressIndex" in a) throw new Error("Provide fresh instructions when selecting lookup tables");
      (isSignerRole(a.role) ? fixed : eligible).add(a.address);
    }
  }
  for (const key of eligible) if (fixed.has(key)) eligible.delete(key);
  return eligible;
}

/** Each new table costs at least 34 bytes. A single matching key only saves 31. */
export function compressAccounts(payer: Address, instructions: readonly Instruction[], snapshot: LookupSnapshot, staticTip?: Address) {
  const eligible = lookupCandidates(payer, instructions);
  if (staticTip) eligible.delete(staticTip);
  const candidates = snapshot.tables
    .map(({ address, keys }) => {
      const hits = new Map<Address, number>();
      keys.forEach((key, i) => {
        if (eligible.has(key) && !hits.has(key)) hits.set(key, i);
      });
      return { address, hits };
    })
    .filter((t) => t.hits.size >= 2);
  // With at most 64 accounts the vector lengths fit one byte. For small candidate sets
  // compare all subsets so an overlapping large table cannot crowd out a better pair.
  let selected = candidates;
  if (candidates.length > 1 && candidates.length <= 8) {
    let bestSaving = 0;
    for (let mask = 1; mask < 1 << candidates.length; mask++) {
      const subset = candidates.filter((_, i) => mask & (1 << i));
      const covered = new Set<Address>();
      for (const t of subset) for (const key of t.hits.keys()) covered.add(key);
      const saving = 31 * covered.size - 34 * subset.length;
      if (saving > bestSaving) {
        bestSaving = saving;
        selected = subset;
      }
    }
  }
  const refs = new Map<Address, { lookupTableAddress: Address; addressIndex: number }>();
  const used: Address[] = [];
  // Take the largest remaining coverage first, breaking ties in the caller's order.
  while (eligible.size >= 2) {
    let best: (typeof candidates)[number] | undefined;
    let count = 1;
    for (const table of selected) {
      let gain = 0;
      for (const key of table.hits.keys()) if (eligible.has(key)) gain++;
      if (gain > count) {
        best = table;
        count = gain;
      }
    }
    if (!best) break;
    used.push(best.address);
    for (const [key, addressIndex] of best.hits) {
      if (eligible.delete(key)) refs.set(key, { lookupTableAddress: best.address, addressIndex });
    }
  }
  const compressed = instructions.map((ix) =>
    !ix.accounts
      ? ix
      : {
          ...ix,
          accounts: ix.accounts.map((meta) => {
            const ref = refs.get(meta.address);
            return ref && !isSignerRole(meta.role) ? { ...meta, role: meta.role, ...ref } : meta;
          }),
        },
  );
  return { instructions: compressed, used, count: refs.size };
}
