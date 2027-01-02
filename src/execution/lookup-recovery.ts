import { getCompiledTransactionMessageDecoder, isAddress, type Address, type TransactionMessageBytes } from "@solana/kit";
import type { LookupSnapshot } from "../lookup-tables.js";
import type { HistoricalTransaction } from "../transactions/read.js";
import { invalidLookup } from "./lookup-binding.js";
import type { LookupRouteReview } from "./route-review.js";
type Entry = LookupRouteReview["entries"][number];

export function resolveLookupEntries(bytes: TransactionMessageBytes, snapshot: LookupSnapshot) {
  const message = getCompiledTransactionMessageDecoder().decode(bytes);
  if (message.version !== 0) return invalidLookup("Lookup routes require v0");
  const tables = new Map(snapshot.tables.map((t) => [t.address, t.keys]));
  const used = new Set<Address>();
  const addresses = new Set(message.staticAccounts);
  const writable: Entry[] = [],
    readonly: Entry[] = [];
  let lookupBytes = 0;
  for (const { lookupTableAddress: table, writableIndexes, readonlyIndexes } of message.addressTableLookups ?? []) {
    const keys = tables.get(table);
    if (!keys || used.has(table) || !(writableIndexes.length + readonlyIndexes.length)) return invalidLookup("Unapproved or duplicate table");
    used.add(table);
    for (const [indexes, out] of [
      [writableIndexes, writable],
      [readonlyIndexes, readonly],
    ] as const) {
      for (const index of indexes) {
        const address = keys[index];
        if (!address || !isAddress(address) || addresses.has(address)) invalidLookup("Invalid or aliased lookup index");
        addresses.add(address);
        out.push(Object.freeze({ table, index, address, writable: out === writable }));
      }
    }
    // The SDK's account ceiling keeps each compact vector count below 128.
    lookupBytes += 34 + writableIndexes.length + readonlyIndexes.length;
  }
  return {
    tables: Object.freeze([...used]),
    entries: Object.freeze([...writable, ...readonly]),
    lookupBytes,
    loadedAddresses: Object.freeze({ writable: Object.freeze(writable.map((e) => e.address)), readonly: Object.freeze(readonly.map((e) => e.address)) }),
  };
}

export function matchesLookupHistory(tx: HistoricalTransaction, snapshot?: LookupSnapshot) {
  if (!snapshot) return true;
  const { entries } = resolveLookupEntries(tx.messageBytes, snapshot);
  const offset = tx.accountKeys.length - entries.length;
  return entries.every(({ address }, i) => address === tx.accountKeys[offset + i]);
}
