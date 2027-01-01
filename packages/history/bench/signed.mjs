import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  createHistoricalProviderSet,
  createHistoricalRpcReader,
  createRecordIdentity,
  createVerificationPolicy,
  verifyHistoricalStream,
  resolveVerificationLimits,
} from "../dist/index.js";
import { hash, integer, meter, scope } from "./measure.mjs";

const count = integer(process.argv[2] ?? "10000", 300000000);
const metrics = meter("signed");
const limits = resolveVerificationLimits({
  maxIdentifierBytes: 64,
  maxRecordBytes: 512,
  maxBatchRecords: 128,
  maxBatchBytes: 65536,
  maxInFlightBytes: 262144,
  maxCheckpointBytes: 16384,
  maxConcurrency: 4,
});
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const prefix = Buffer.concat([
  Buffer.of(1, 0, 1, 2),
  publicKey.export({ format: "der", type: "spki" }).subarray(-32),
  Buffer.alloc(31),
  Buffer.of(2),
  Buffer.alloc(32, 5),
  Buffer.of(1, 1, 1, 0, 4),
]);
const perSlot = 128;
let current,
  requests = 0,
  produced = 0,
  payloadBytes = 0;
function block(start) {
  const slot = BigInt(1 + start / perSlot);
  const records = [],
    transactions = [];
  const blockhash = hash(Number(slot) + 10);
  for (let i = start; i < Math.min(start + perSlot, count); i++) {
    const data = Buffer.alloc(4);
    data.writeUInt32LE(i);
    const message = Buffer.concat([prefix, data]);
    const signature = sign(null, message, privateKey);
    const transactionBytes = Buffer.concat([Buffer.of(1), signature, message]);
    const identity = createRecordIdentity({
      ...scope,
      slot,
      blockHash: blockhash,
      transactionIndex: i - start,
      instructionPath: [0],
      transactionId: { transactionVersion: "legacy", scheme: "ed25519", bytes: signature },
    });
    records.push({ schemaVersion: 1, identity, transactionBytes });
    transactions.push({ version: "legacy", transaction: [transactionBytes.toString("base64"), "base64"], meta: { err: null } });
    payloadBytes += transactionBytes.length;
  }
  return { records, rpc: { blockhash, parentSlot: slot - 1n, previousBlockhash: hash(Number(slot) + 9), transactions } };
}

// Independent client instances over one synthetic fixture. Each reader ingests
// the wire and metadata separately. There is no network or consensus claim.
function reader(sourceId) {
  return createHistoricalRpcReader(
    {
      getGenesisHash: () => ({ send: async () => scope.genesisHash }),
      getSlot: () => ({ send: async () => BigInt(Math.ceil(count / perSlot)) }),
      getBlock: (slot) => ({
        send: async () => {
          requests++;
          assert.equal(slot, current.rpc.parentSlot + 1n);
          return current.rpc;
        },
      }),
    },
    { expectedGenesisHash: scope.genesisHash, sourceId, limits },
  );
}
const providerSet = createHistoricalProviderSet(
  new Map([
    [reader("a"), "first"],
    [reader("b"), "second"],
  ]),
  { limits },
);
async function* source() {
  for (let start = 0; start < count; start += perSlot) {
    current = block(start);
    const observations = await providerSet.readSlot(current.rpc.parentSlot + 1n);
    for (const record of current.records) {
      produced++;
      yield { record, observations };
    }
  }
}
let verified = 0,
  batches = 0,
  frameBytes = 0,
  maxBatchBytes = 0,
  firstBatchMs;
const start = performance.now();
for await (const batch of verifyHistoricalStream(source(), createVerificationPolicy(scope), { providerSet, limits })) {
  firstBatchMs ??= Math.round(performance.now() - start);
  assert.equal(batch.startIndex, BigInt(verified));
  assert(batch.byteLength <= limits.maxBatchBytes && batch.results.length <= limits.maxBatchRecords);
  for (const { identity, result } of batch.results) {
    assert.equal(identity.slot * 128n - 128n + BigInt(identity.transactionIndex), BigInt(verified));
    assert.equal(result.dependency, "ready");
    assert.equal(result.sourceAgreement, "agreed");
    assert.equal(result.signature, "valid");
    verified++;
  }
  assert.equal(produced, verified);
  batches++;
  frameBytes += batch.byteLength;
  maxBatchBytes = Math.max(maxBatchBytes, batch.byteLength);
  metrics.sample();
  if (verified % 64000 === 0) console.error("Verified", verified, "of", count);
}
assert.equal(verified, count);
assert.equal(requests, 2 * Math.ceil(count / perSlot));
const recordsPerSecond = Math.round((verified * 1000) / (performance.now() - start));
metrics.finish({
  verified,
  requests,
  batches,
  payloadBytes,
  frameBytes,
  framingAndIdentityBytes: frameBytes - payloadBytes,
  maxBatchBytes,
  firstBatchMs,
  recordsPerSecond,
});
