import { generateKeyPairSync, sign } from "node:crypto";
import { expect } from "vitest";
import {
  createHistoricalProviderSet,
  createHistoricalRpcReader,
  createRecordIdentity,
  encodeHistoricalRecord,
  resolveExpectedCoverage,
  resolveVerificationLimits,
  validateManifest,
  type CanonicalRecordId,
  type HistoricalStreamInput,
} from "../src/index.js";
import { createMemoryCoverageStore, streamingProfiles, type RecoveryBatch } from "../src/recoveryApi.js";
import { hash, scope } from "./coverage-fixture.js";

export const width = 10_000;
export const batchSize = 250;

// One signed block per partition. Keep the identity index across restarts and
// reconstruct the wire for the active block from its signature and ordinal.
export function signedWindow(partitionCount: number) {
  const limits = resolveVerificationLimits({
    ...streamingProfiles[512],
    maxIntervals: 100_000,
    maxCheckpointBytes: 4 * 1024 * 1024,
    maxConcurrency: 4,
  });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const prefix = Buffer.concat([
    Buffer.of(1, 0, 1, 2),
    publicKey.export({ format: "der", type: "spki" }).subarray(-32),
    Buffer.alloc(31),
    Buffer.of(2),
    Buffer.alloc(32, 6),
    Buffer.of(1, 1, 0, 4),
  ]);
  function message(partitionId: number, index: number) {
    const data = Buffer.alloc(4);
    data.writeUInt32LE(partitionId * width + index);
    return Buffer.concat([prefix, data]);
  }
  const endSlotExclusive = scope.startSlot + BigInt(partitionCount);
  const blocks = Array.from({ length: partitionCount }, (_, partitionId) => {
    const slot = scope.startSlot + BigInt(partitionId);
    const blockHash = hash(Number(slot));
    const identities = Array.from({ length: width }, (_, transactionIndex) =>
      createRecordIdentity({
        ...scope,
        slot,
        blockHash,
        transactionIndex,
        instructionPath: [0],
        transactionId: { transactionVersion: "legacy", scheme: "ed25519", bytes: sign(null, message(partitionId, transactionIndex), privateKey) },
      }),
    );
    return { slot, blockHash, parentSlot: slot - 1n, previousBlockhash: hash(Number(slot) - 1), identities, expectedRecords: BigInt(width) };
  });
  const manifest = validateManifest(
    {
      schemaVersion: 1,
      manifestRef: "signed-window",
      scope: { ...scope, endSlotExclusive },
      expectedRecords: BigInt(width * partitionCount),
      ranges: [{ startSlot: scope.startSlot, endSlotExclusive, status: "available", evidenceRef: "index", blocks }],
    },
    limits,
  );
  const expected = resolveExpectedCoverage(manifest, (candidate) => candidate === manifest);
  function wire(identity: CanonicalRecordId) {
    return Buffer.concat([Buffer.of(1), identity.transactionId.bytes, message(Number(identity.slot - scope.startSlot), identity.transactionIndex)]);
  }
  function provider(sourceId: string) {
    return createHistoricalRpcReader(
      {
        getGenesisHash: () => ({ send: async () => scope.genesisHash }),
        getSlot: () => ({ send: async () => endSlotExclusive - 1n }),
        getBlock: (slot) => ({
          send: async () => {
            const block = blocks[Number(slot - scope.startSlot)]!;
            return {
              blockhash: block.blockHash,
              parentSlot: block.parentSlot,
              previousBlockhash: block.previousBlockhash,
              transactions: block.identities.map((id) => ({ version: "legacy", transaction: [wire(id).toString("base64"), "base64"], meta: { err: null } })),
            };
          },
        }),
      },
      { sourceId, expectedGenesisHash: scope.genesisHash, limits },
    );
  }
  const providers = () =>
    createHistoricalProviderSet(
      new Map([
        [provider("a"), "one"],
        [provider("b"), "two"],
      ]),
      { limits },
    );
  const providerSet = providers();
  const store = createMemoryCoverageStore();
  const options = (partitionId: number) => ({ partitionId, partitionCount, providerSet, store, batchSize, evidenceRef: "signed-blocks" });
  async function inputs(partitionId: number) {
    const block = blocks[partitionId]!;
    const observations = await providerSet.readSlot(block.slot);
    return (index: number): HistoricalStreamInput => {
      const identity = block.identities[index]!;
      const record = encodeHistoricalRecord({ schemaVersion: 1, identity, transactionBytes: wire(identity) });
      return { record, observations, position: { manifestRef: manifest.manifestRef, position: BigInt(partitionId * width + index) } };
    };
  }
  function record(position: number) {
    const identity = blocks[Math.floor(position / width)]!.identities[position % width]!;
    return { schemaVersion: 1 as const, identity, transactionBytes: wire(identity) };
  }
  function* rows(start = 0, end = partitionCount * width) {
    for (let p = start; p < end; p++) yield record(p);
  }
  return { expected, options, inputs, providers, manifest, record, rows, limits };
}

export function verified(batch: RecoveryBatch) {
  expect(
    batch.results.every(
      ({ result, status, duplicate }) =>
        !duplicate &&
        result.signature === "valid" &&
        result.inclusion === "verified" &&
        result.execution === "successful" &&
        result.sourceAgreement === "agreed" &&
        status.dependency === "ready",
    ),
  ).toBe(true);
  return batch.results.length;
}

// Select exactly one position per group of ten. Adjacent missing positions
// can merge into one interval, so compare the positions rather than run counts.
export function absent(position: number) {
  return position % 10 === (Math.imul(Math.floor(position / 10), 2654435761) >>> 0) % 10;
}
