import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createHistoricalRpcReader,
  createRecordIdentity,
  createMerkleProof,
  decodeHistoricalArchive,
  encodeHistoricalArchive,
  encodeRecordIdentity,
  resolveExpectedCoverage,
  validateManifest,
  verifyMerkleProof,
  type HistoricalRecord,
  type MerkleRoot,
} from "@typehelm/history";
import block from "./signed-block.json" with { type: "json" };
import pin from "./pin.json" with { type: "json" };

// Each adapter returns a fresh copy. Only the dissenting reader reports a
// failed execution for the second transaction. No private keys or RPC URLs.
export function fixtureReader(sourceId: string, disagree = false) {
  const slot = BigInt(pin.scope.startSlot);
  return createHistoricalRpcReader(
    {
      getGenesisHash: () => ({ send: async () => pin.scope.genesisHash }),
      getSlot: () => ({ send: async () => slot }),
      getBlock: (requested) => ({
        send: async () => {
          assert.equal(requested, slot);
          const copy = structuredClone(block);
          if (disagree) Object.assign(copy.transactions[1]!.meta, { err: "AccountNotFound" });
          return copy;
        },
      }),
    },
    { sourceId, expectedGenesisHash: pin.scope.genesisHash },
  );
}

export async function buildExample(directory: string) {
  const observation = await fixtureReader("import").readSlot(BigInt(pin.scope.startSlot));
  if (observation.status !== "available") throw new Error("Expected the demo block");
  const { slot, blockHash, parentSlot, previousBlockhash, transactions } = observation.block;
  // Every fixture transaction invokes our program at instruction zero.
  const records = transactions.map(({ transactionId, transactionIndex, transactionBytes }): HistoricalRecord => ({
    schemaVersion: 1,
    identity: createRecordIdentity({
      genesisHash: pin.scope.genesisHash,
      programId: pin.scope.programId,
      slot,
      blockHash,
      transactionId,
      transactionIndex,
      instructionPath: [0],
    }),
    transactionBytes,
  }));
  const expectedRecords = String(records.length);
  const manifest = {
    schemaVersion: 1,
    manifestRef: "signed-demo",
    scope: pin.scope,
    expectedRecords,
    ranges: [
      {
        status: "available",
        startSlot: pin.scope.startSlot,
        endSlotExclusive: pin.scope.endSlotExclusive,
        evidenceRef: "demo-block-10",
        blocks: [
          {
            slot: String(slot),
            blockHash,
            parentSlot: String(parentSlot),
            previousBlockhash,
            expectedRecords,
            identities: records.map((record) => Buffer.from(encodeRecordIdentity(record.identity)).toString("hex")),
          },
        ],
      },
    ],
  };
  // The bundled pin predates this run. A publisher cannot select the
  // expected digest by changing the input block or the archive footer.
  const text = JSON.stringify(manifest);
  assert.equal(createHash("sha256").update(text).digest("hex"), pin.manifestSha256);
  const snapshot = validateManifest(manifest);
  const coverage = resolveExpectedCoverage(snapshot, (candidate) => candidate === snapshot);
  assert.equal(pin.root.algorithm, "sha256");
  assert.equal(pin.root.schemaVersion, 1);
  const root: MerkleRoot = { ...pin.root, schemaVersion: pin.root.schemaVersion, algorithm: pin.root.algorithm, leafCount: BigInt(pin.root.leafCount) };
  const options = { scope: coverage.scope, treeId: root.treeId, coverage, compression: "prefix-rle" as const };

  // Materialize only this small fixture. Use reconstructHistoricalArchive
  // with a transactional sink for archives larger than a batch.
  const parts: Uint8Array[] = [];
  for await (const part of encodeHistoricalArchive(records, options)) parts.push(part);
  const archive = Buffer.concat(parts);
  const restored = await decodeHistoricalArchive(archive, root, options);
  const proof = await createMerkleProof(restored.records, 1n, options);
  assert.equal(proof.leafIndex, 1n);
  assert(await verifyMerkleProof(restored.records[1]!, proof, root, options));

  writeFileSync(join(directory, "manifest.json"), text, { flag: "wx" });
  writeFileSync(join(directory, "pin.json"), JSON.stringify(pin), { flag: "wx" });
  writeFileSync(join(directory, "history.thar"), archive, { flag: "wx" });
  return { records: restored.records, coverage, root };
}
