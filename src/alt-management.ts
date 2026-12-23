import {
  AccountRole,
  address,
  getAddressEncoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  getTransactionMessageSize,
  type Address,
  type Commitment,
  type GetMinimumBalanceForRentExemptionApi,
  type GetMultipleAccountsApi,
  type Instruction,
  type Rpc,
  type TransactionSigner,
} from "@solana/kit";
import { batchBytes, batchLayout, copyInstructions, messageFor } from "./batch-layout.js";
import { compressAccounts, HEADER_BYTES, LOOKUP_PROGRAM, lookupCandidates, readLookupStates, type LookupSnapshot } from "./lookup-tables.js";

type Reader = Rpc<GetMultipleAccountsApi>;
type ManagementRpc = Rpc<GetMultipleAccountsApi & GetMinimumBalanceForRentExemptionApi>;
type ReadOptions = { commitment?: Commitment; abortSignal?: AbortSignal };
const programAddress = address(LOOKUP_PROGRAM);
const history = address("SysvarS1otHashes111111111111111111111111111");
const encoder = getAddressEncoder();

export interface LookupManagementOptions extends ReadOptions {
  lookupTables?: readonly Address[];
  /** Only these shared accounts may be added to a public table, in preference order. */
  reusableAddresses: readonly Address[];
  /** Maximum additional deposit for this plan. Excludes transaction fees. */
  maxRentLamports: bigint;
  maxWireBytes?: number;
  /** Reserve space for a nonzero or dynamic priority bid. Defaults to true. */
  reservePrice?: boolean;
}
export interface LookupManagementPlan {
  action: "skip" | "reuse" | "wait" | "create" | "extend";
  reason: "fits" | "warming" | "capacity" | "rent" | "setup" | "occupied";
  /** Candidate tables for a fresh planNextBatch call after any setup and warmup. */
  lookupTables: Address[];
  table?: Address;
  addedAddresses: Address[];
  rentLamports: bigint;
  setupTransactions: Instruction[][];
  projectedBytes?: number;
}

function balance(value: bigint) {
  if (typeof value !== "bigint" || value < 0n || value > 0xffff_ffff_ffff_ffffn) throw new RangeError("Invalid lookup table lamports");
  return value;
}

// SlotHashes is a bincode vector of (u64, [u8; 32]) with possible trailing padding.
async function recentSlots(rpc: Reader, commitment: Commitment, abortSignal?: AbortSignal) {
  const { context, value } = await rpc.getMultipleAccounts([history], { commitment, encoding: "base64" }).send({ abortSignal });
  abortSignal?.throwIfAborted();
  const a = value[0];
  if (!a || a.owner !== "Sysvar1111111111111111111111111111111111111" || a.executable || a.data[1] !== "base64" || typeof context.slot !== "bigint")
    throw new Error("Invalid SlotHashes account");
  const raw = Uint8Array.from(getBase64Encoder().encode(a.data[0]));
  const view = new DataView(raw.buffer);
  const count = raw.length < 8 ? 0 : Number(view.getBigUint64(0, true));
  if (count < 1 || count > 512 || raw.length < 8 + 40 * count) throw new Error("Invalid SlotHashes length");
  const slots = Array.from({ length: count }, (_, i) => view.getBigUint64(8 + 40 * i, true));
  if (slots.some((s, i) => s > context.slot || (i > 0 && s >= slots[i - 1]!))) throw new Error("Invalid SlotHashes order");
  return slots;
}

async function newTable(rpc: Reader, payer: Address, commitment: Commitment, abortSignal?: AbortSignal) {
  const slots = await recentSlots(rpc, commitment, abortSignal);
  for (const slot of slots.slice(0, 8)) {
    const data = new Uint8Array(13);
    new DataView(data.buffer).setBigUint64(4, slot, true);
    const [table, bump] = await getProgramDerivedAddress({ programAddress, seeds: [encoder.encode(payer), data.subarray(4, 12)] });
    const { value } = await rpc.getMultipleAccounts([table], { commitment, encoding: "base64" }).send({ abortSignal });
    abortSignal?.throwIfAborted();
    if (value[0] === null) {
      data[12] = bump;
      return { table, data };
    }
  }
  return null;
}

function setup(payer: TransactionSigner, table: Address, added: Address[], create?: Uint8Array) {
  const accounts = [
    { address: table, role: AccountRole.WRITABLE },
    { address: payer.address, role: AccountRole.READONLY_SIGNER, signer: payer },
    { address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer },
    { address: address("11111111111111111111111111111111"), role: AccountRole.READONLY },
  ];
  const transactions: Instruction[][] = [];
  let prefix: Instruction[] = create ? [{ programAddress, accounts, data: create }] : [];
  let offset = 0;
  while (offset < added.length) {
    // The vector length is fixed-width. Each additional address adds exactly 32 bytes.
    const data = new Uint8Array(12);
    data[0] = 2;
    const base = getTransactionMessageSize(messageFor(payer.address, [...prefix, { programAddress, accounts, data }]));
    // Reserve a byte for the compact instruction data length crossing 127.
    const capacity = Math.floor((1232 - base - 1) / 32);
    if (capacity < 1) throw new Error("Lookup setup exceeds transaction size limit");
    const chunk = added.slice(offset, offset + capacity);
    const payload = new Uint8Array(12 + chunk.length * 32);
    payload[0] = 2;
    new DataView(payload.buffer).setBigUint64(4, BigInt(chunk.length), true);
    chunk.forEach((key, i) => payload.set(encoder.encode(key), 12 + i * 32));
    transactions.push([...prefix, { programAddress, accounts, data: payload }]);
    prefix = [];
    offset += chunk.length;
  }
  return transactions;
}

/** Quote the smallest useful extension or creation for one caller-approved batch. Never signs or submits. */
export async function planLookupTable(
  rpc: ManagementRpc,
  payer: TransactionSigner,
  groups: readonly (readonly Instruction[])[],
  options: LookupManagementOptions,
): Promise<LookupManagementPlan> {
  const { commitment = "confirmed", abortSignal, maxWireBytes = 1232, reservePrice = true, maxRentLamports } = options;
  abortSignal?.throwIfAborted();
  balance(maxRentLamports);
  if (!Number.isInteger(maxWireBytes) || maxWireBytes < 1 || maxWireBytes > 1232) throw new RangeError("Invalid maxWireBytes");
  if (typeof reservePrice !== "boolean") throw new TypeError("reservePrice must be a boolean");
  if (!groups.length) throw new Error("Expected at least one batch group");
  const { instructions, accountCount, signatureCount } = batchLayout(payer.address, groups.map(copyInstructions));
  const skip: LookupManagementPlan = { action: "skip", reason: "capacity", lookupTables: [], addedAddresses: [], rentLamports: 0n, setupTransactions: [] };
  if (accountCount + 1 > 64 || signatureCount > 12 || instructions.length + 1 + Number(reservePrice) > 64) return skip;
  const eligible = lookupCandidates(payer.address, instructions);
  const allowed = [...new Set(options.reusableAddresses)].filter((k) => eligible.has(k));
  const plain = batchBytes(payer.address, instructions, reservePrice);
  if (plain <= maxWireBytes) return { ...skip, reason: "fits", projectedBytes: plain };
  const ids = options.lookupTables ?? [];
  const state = ids.length ? await readLookupStates(rpc, ids, commitment, abortSignal) : { slot: 0n, tables: [] };
  const live = state.tables.filter((t) => t.deactivation === null);
  function measure(tables: LookupSnapshot["tables"]) {
    const compressed = compressAccounts(payer.address, instructions, { slot: state.slot, tables });
    return { lookupTables: compressed.used, projectedBytes: batchBytes(payer.address, compressed.instructions, reservePrice) };
  }
  const active = live.map((t) => ({ address: t.address, keys: t.active }));
  const current = measure(active);
  if (current.projectedBytes <= maxWireBytes) return { ...skip, ...current, action: "reuse", reason: "fits" };
  const warm = live.some((t) => t.active.length < t.keys.length) ? measure(live) : current;
  if (warm.projectedBytes <= maxWireBytes) return { ...skip, ...warm, action: "wait", reason: "warming" };
  const fallback = { ...skip, ...current };
  const stored = new Set(live.flatMap((t) => t.keys));
  const missing = allowed.filter((k) => !stored.has(k));
  // A new index replaces at most 32 static bytes with one index byte.
  const minimumAdds = Math.ceil((warm.projectedBytes - maxWireBytes) / 31);
  if (missing.length < minimumAdds) return fallback;

  // Compare the additional balance required, including any excess already deposited.
  const rents = new Map<number, bigint>();
  let best: LookupManagementPlan | undefined;
  async function consider(table: Address, keys: Address[], lamports: bigint, create?: Uint8Array) {
    const other = live.filter((t) => t.address !== table);
    for (let count = minimumAdds; count <= missing.length && keys.length + count <= 256; count++) {
      const addedAddresses = missing.slice(0, count);
      const fit = measure([...other, { address: table, keys: [...keys, ...addedAddresses] }]);
      if (fit.projectedBytes > maxWireBytes || !fit.lookupTables.includes(table)) continue;
      const space = HEADER_BYTES + 32 * (keys.length + count);
      if (!rents.has(space)) {
        const rent = await rpc.getMinimumBalanceForRentExemption(BigInt(space), { commitment }).send({ abortSignal });
        abortSignal?.throwIfAborted();
        rents.set(space, balance(rent));
      }
      const delta = rents.get(space)! - balance(lamports);
      const rentLamports = delta > 0n ? delta : 0n;
      if (rentLamports > maxRentLamports) {
        fallback.reason = "rent";
        return;
      }
      const setupTransactions = setup(payer, table, addedAddresses, create);
      if (!best || rentLamports < best.rentLamports || (rentLamports === best.rentLamports && setupTransactions.length < best.setupTransactions.length))
        best = { ...fit, action: create ? "create" : "extend", reason: "setup", table, addedAddresses, rentLamports, setupTransactions };
      return;
    }
  }
  for (const t of live) if (t.authority === payer.address && t.keys.length < 256) await consider(t.address, t.keys, t.balance);
  // Reuse the existing account header and avoid a second table whenever extension fits.
  if (!best && missing.length >= 2 && warm.projectedBytes + 34 - 31 * missing.length <= maxWireBytes) {
    const fresh = await newTable(rpc, payer.address, commitment, abortSignal);
    if (fresh) await consider(fresh.table, [], 0n, fresh.data);
    else if (fallback.reason !== "rent") fallback.reason = "occupied";
  }
  return best ?? fallback;
}

export interface LookupRetirementPlan {
  action: "deactivate" | "wait" | "close";
  instructions: Instruction[];
  /** Gross table balance, before transaction fees. */
  balanceLamports: bigint;
}

/** Call only for an explicitly retired table. Refunds always go to the authority. */
export async function planLookupRetirement(
  rpc: Reader,
  authority: TransactionSigner,
  table: Address,
  { commitment = "confirmed", abortSignal }: ReadOptions = {},
): Promise<LookupRetirementPlan> {
  abortSignal?.throwIfAborted();
  const { tables, slot } = await readLookupStates(rpc, [table], commitment, abortSignal);
  const state = tables[0]!;
  if (state.authority !== authority.address) throw new Error("Lookup table authority mismatch or frozen table");
  const balanceLamports = balance(state.balance);
  const accounts = [
    { address: table, role: AccountRole.WRITABLE },
    { address: authority.address, role: AccountRole.READONLY_SIGNER, signer: authority },
  ];
  if (state.deactivation === null)
    return { action: "deactivate", balanceLamports, instructions: [{ programAddress, accounts, data: Uint8Array.of(3, 0, 0, 0) }] };
  if (state.deactivation >= slot || state.deactivation >= (await recentSlots(rpc, commitment, abortSignal)).at(-1)!)
    return { action: "wait", balanceLamports, instructions: [] };
  return {
    action: "close",
    balanceLamports,
    instructions: [{ programAddress, accounts: [...accounts, { address: authority.address, role: AccountRole.WRITABLE }], data: Uint8Array.of(4, 0, 0, 0) }],
  };
}
