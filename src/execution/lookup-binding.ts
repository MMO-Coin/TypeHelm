import { isAddress, isWritableRole, type Address, type Commitment, type GetGenesisHashApi, type GetMultipleAccountsApi, type Rpc } from "@solana/kit";
import { compressAccounts, loadLookupTables } from "../lookup-tables.js";
import { copyInstructions } from "../batch-layout.js";
import { checkTransactionCluster } from "../transactions/capabilities.js";
import { TransactionCompatibilityError } from "../transactions/errors.js";
import type { ResourceEstimationRequest } from "../transactions/resources.js";
import type { LookupRouteReview } from "./route-review.js";

type TableReader = Rpc<GetMultipleAccountsApi>;
export type LookupRouteRpc = Rpc<GetGenesisHashApi & GetMultipleAccountsApi>;

export function invalidLookup(reason: string, cause?: unknown): never {
  throw new TransactionCompatibilityError("INVALID_LOOKUP_TABLE", reason, { field: "lookupTables" }, { cause });
}

function checkTables(tables: readonly Address[]) {
  if (!Array.isArray(tables) || tables.length > 100 || new Set(tables).size !== tables.length || tables.some((t) => !isAddress(t)))
    invalidLookup("Expected distinct approved lookup tables");
}

// Bind the actual indexes and merged privileges. A later append to a table
// does not invalidate a previously reviewed mapping.
function mapping(request: ResourceEstimationRequest) {
  if (request.version === 1 || !request.lookupSnapshot || !request.lookupTables) return invalidLookup("Expected a v0 route with its original lookup snapshot");
  const { feePayer, instructions, lookupTables, lookupSnapshot } = request;
  checkTables(lookupTables);
  if (lookupTables.length !== lookupSnapshot.tables.length || lookupSnapshot.tables.some((t, i) => t.address !== lookupTables[i] || t.keys.length > 256))
    invalidLookup("Unexpected lookup snapshot");
  const payer = typeof feePayer === "string" ? feePayer : feePayer.address;
  const compressed = compressAccounts(payer, instructions, lookupSnapshot);
  const keys = new Map<Address, { table: Address; index: number; writable: boolean }>();
  for (const ix of compressed.instructions)
    for (const a of ix.accounts ?? []) {
      if (!("lookupTableAddress" in a)) continue;
      keys.set(a.address, { table: a.lookupTableAddress, index: a.addressIndex, writable: isWritableRole(a.role) || !!keys.get(a.address)?.writable });
    }
  return JSON.stringify(["typehelm:lookup:v1", payer, lookupTables, ...keys]);
}

export function lookupBinding(request: ResourceEstimationRequest) {
  if (!("lookupBinding" in request)) return;
  const expected = mapping(request);
  if (request.lookupBinding !== expected) invalidLookup("Reviewed address lookup mapping changed");
  return expected;
}

async function readTables(rpc: Partial<TableReader>, addresses: readonly Address[], commitment: Commitment, signal?: AbortSignal, minimum?: bigint) {
  try {
    const loaded = await loadLookupTables(rpc, addresses, commitment, signal, minimum);
    if (!loaded) return invalidLookup("Missing approved lookup tables");
    return loaded;
  } catch (error) {
    signal?.throwIfAborted();
    return invalidLookup("Cannot verify active lookup tables", error);
  }
}

/** Read only caller-approved existing tables. No creation, extension or payment. */
export async function bindLookupRoute<T extends ResourceEstimationRequest>(
  rpc: LookupRouteRpc,
  request: T,
  addresses: readonly Address[],
  options: { expectedGenesisHash: string; abortSignal?: AbortSignal },
) {
  if (request.version === 1 || request.lookupTables !== undefined || request.lookupSnapshot !== undefined || "lookupBinding" in request)
    invalidLookup("Use a fresh uncompressed v0 request");
  checkTables(addresses);
  if (!addresses.length) invalidLookup("No approved lookup tables");
  const lookupTables = addresses.slice();
  const base = { ...request, instructions: copyInstructions(request.instructions) };
  const { abortSignal, expectedGenesisHash } = options;
  await checkTransactionCluster(rpc, expectedGenesisHash, 0, abortSignal);
  const lookupSnapshot = await readTables(rpc, lookupTables, base.commitment ?? "confirmed", abortSignal);
  const bound = { ...base, lookupTables, lookupSnapshot, version: 0 as const };
  return { ...bound, lookupBinding: mapping(bound) };
}

export async function verifyActiveLookups(rpc: object, route: LookupRouteReview | undefined, commitment: Commitment, signal?: AbortSignal) {
  if (!route?.entries.length) return;
  if (!route.bound && typeof (rpc as Partial<TableReader>).getMultipleAccounts !== "function") return; // Legacy offline snapshot callers.
  const snapshot = await readTables(rpc, route.tables, commitment, signal, route.verificationSlot);
  const tables = new Map(snapshot.tables.map((t) => [t.address, t.keys]));
  for (const entry of route.entries) if (tables.get(entry.table)?.[entry.index] !== entry.address) invalidLookup("Active lookup index changed");
}
