import { generateKeyPairSync, sign } from "node:crypto";
import { expect } from "vitest";
import { createHistoricalRpcReader, createRecordIdentity, resolveExpectedCoverage, validateManifest, type HistoricalRecord } from "../src/index.js";

export const hash = (i: number) => "1".repeat(31) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZ"[i]!;
export const scope = {
  genesisHash: hash(1),
  programId: hash(2),
  startSlot: 10n,
  endSlotExclusive: 11n,
  commitment: "finalized",
  filterVersion: 1,
  orderingVersion: 1,
} as const;
export const error = (code: string) => expect.objectContaining({ name: "HistoryError", code });
const key = generateKeyPairSync("ed25519");
const publicKey = key.publicKey.export({ type: "spki", format: "der" }).subarray(-32);

export function row(index: number): HistoricalRecord {
  const message = Buffer.concat([Buffer.of(1, 0, 1, 2), publicKey, Buffer.alloc(31), Buffer.of(2), Buffer.alloc(32, 6), Buffer.of(1, 1, 0, 1, index)]);
  const signature = sign(null, message, key.privateKey);
  return {
    schemaVersion: 1,
    identity: createRecordIdentity({
      ...scope,
      slot: 10n,
      blockHash: hash(10),
      transactionIndex: index,
      instructionPath: [0],
      transactionId: { transactionVersion: "legacy", scheme: "ed25519", bytes: signature },
    }),
    transactionBytes: Buffer.concat([Buffer.of(1), signature, message]),
  };
}
export function range(slot: number, status: "available" | "missing" | "verified-empty", expectedRecords: bigint, records?: HistoricalRecord[]) {
  return {
    startSlot: BigInt(slot),
    endSlotExclusive: BigInt(slot + 1),
    status,
    evidenceRef: "block",
    blocks: [
      {
        slot: BigInt(slot),
        parentSlot: BigInt(slot - 1),
        blockHash: hash(slot),
        previousBlockhash: hash(slot - 1),
        expectedRecords,
        ...(records ? { identities: records.map((r) => r.identity) } : {}),
      },
    ],
  };
}
export function manifest(records: HistoricalRecord[], status: "available" | "missing" = "available") {
  const expectedRecords = BigInt(records.length);
  return validateManifest({ schemaVersion: 1, manifestRef: "fixture", scope, expectedRecords, ranges: [range(10, status, expectedRecords, records)] });
}
export function accepted(records: HistoricalRecord[], status: "available" | "missing" = "available") {
  return resolveExpectedCoverage(manifest(records, status), () => true);
}
export function reader(id: string, records: HistoricalRecord[], outcome: () => unknown = () => ({ err: null }), genesisHash = scope.genesisHash) {
  return createHistoricalRpcReader(
    {
      getGenesisHash: () => ({ send: async () => genesisHash }),
      getSlot: () => ({ send: async () => 10n }),
      getBlock: () => ({
        send: async () => ({
          blockhash: hash(10),
          parentSlot: 9n,
          previousBlockhash: hash(9),
          transactions: records.map((r) => ({
            version: "legacy",
            transaction: [Buffer.from(r.transactionBytes).toString("base64"), "base64"],
            meta: outcome(),
          })),
        }),
      }),
    },
    { sourceId: id, expectedGenesisHash: genesisHash },
  );
}
export const at = (position: bigint) => ({ manifestRef: "fixture", position });

export function countedWindow(expectedRecords: bigint | null) {
  const ranges =
    expectedRecords === null
      ? [{ startSlot: 10n, endSlotExclusive: 11n, status: "unknown" }]
      : [range(10, expectedRecords === 0n ? "verified-empty" : "missing", expectedRecords)];
  const input = validateManifest({ schemaVersion: 1, manifestRef: "fixture", scope, expectedRecords, ranges });
  return resolveExpectedCoverage(input, () => true);
}
