import { decodeRecordIdentity } from "./canonical.js";
import { ascii, hex, sha256 } from "./digest.js";
import { HistoryError } from "./errors.js";
import { restoreSnapshot, type MerkleSnapshot } from "./frontier.js";
import { encodeRecordIdentity } from "./identity.js";
import { assertWithinLimit, defaultVerificationLimits, type VerificationLimits } from "./limits.js";
import type { RecordPosition } from "./manifest.js";
import type { CanonicalRecordId } from "./types.js";

/** The last durably recorded batch. Offsets count input records in this partition. */
export interface VerificationCursor {
  readonly schemaVersion: 1;
  readonly partitionId: string;
  readonly sourceRef: string;
  readonly contextHash: string;
  readonly batchIndex: bigint;
  readonly replayFrom: bigint;
  readonly nextIndex: bigint;
  readonly lastIdentity: CanonicalRecordId;
  readonly lastPosition?: RecordPosition;
  readonly previousOperationId: string | null;
  readonly batchDigest: string;
  readonly operationId: string;
  readonly merkle?: MerkleSnapshot;
}

type Body = Omit<VerificationCursor, "operationId">;
const magic = "THCP1.";
const merkleMagic = "THCP2.";
const maxIndex = 1n << 64n;

export function stale(message: string): never {
  throw new HistoryError("STALE_CHECKPOINT", message);
}

export function label(value: unknown): string {
  if (typeof value !== "string" || !/^[!-~]{1,256}$/.test(value)) stale("Invalid checkpoint reference");
  return value;
}

// Coverage checkpoints use a separate JSON envelope. THCP1 and THCP2 remain
// the input-ordinal formats used by verifyCheckpointedStream.
export async function sealCoverageEnvelope(payload: string, limits: VerificationLimits) {
  assertWithinLimit("maxCheckpointBytes", payload.length, limits);
  const digest = await sha256(ascii(payload));
  const header = JSON.stringify({ schemaVersion: 1, length: payload.length, digest });
  const text = header.slice(0, -1) + ',"payload":' + payload + "}";
  assertWithinLimit("maxCheckpointBytes", text.length, limits);
  return { digest, bytes: ascii(text) };
}

/** Only torn or damaged envelopes are eligible for fallback. Never bypass a
 * valid checksum with an incompatible context or unsupported version. */
export async function openCoverageEnvelope(bytes: Uint8Array, limits: VerificationLimits) {
  assertWithinLimit("maxCheckpointBytes", bytes.length, limits);
  let text = "";
  for (let i = 0; i < bytes.length; i += 4096) text += String.fromCharCode(...bytes.subarray(i, i + 4096));
  const header = /^\{"schemaVersion":([0-9]+),"length":(0|[1-9][0-9]{0,15}),"digest":"([a-f0-9]{64})","payload":/.exec(text);
  if (!header || !text.endsWith("}") || /[^ -~]/.test(text)) return null;
  if (header[1] !== "1") throw new HistoryError("UNSUPPORTED_SCHEMA", "Unknown coverage checkpoint version");
  const payload = text.slice(header[0].length, -1);
  if (String(payload.length) !== header[2] || (await sha256(ascii(payload))) !== header[3]) return null;
  return { payload, digest: header[3]! };
}

function digest(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) stale("Invalid checkpoint digest");
  return value;
}

function integer(value: unknown, max = maxIndex - 1n): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value) || BigInt(value) > max) stale("Invalid checkpoint index");
  return BigInt(value);
}

function payload(body: Body, limits: VerificationLimits) {
  const last = body.lastPosition;
  const tree = body.merkle;
  return JSON.stringify([
    body.schemaVersion,
    body.partitionId,
    body.sourceRef,
    body.contextHash,
    body.batchIndex.toString(),
    body.replayFrom.toString(),
    body.nextIndex.toString(),
    hex(encodeRecordIdentity(body.lastIdentity, limits)),
    last ? [last.manifestRef, last.position.toString()] : null,
    body.previousOperationId,
    body.batchDigest,
    ...(tree ? [[tree.root.treeId, tree.root.contextHash, tree.root.hash, tree.frontier]] : []),
  ]);
}

export async function sealCheckpoint(body: Body, limits: VerificationLimits) {
  const text = payload(body, limits);
  const prefix = body.merkle ? merkleMagic : magic;
  assertWithinLimit("maxCheckpointBytes", prefix.length + 65 + text.length, limits);
  const operationId = await sha256(ascii(prefix + text));
  const cursor = Object.freeze({ ...body, operationId });
  return { cursor, bytes: ascii(prefix + operationId + "." + text) };
}

/** Decode a bounded, canonical envelope. Its checksum does not authenticate a storage provider. */
export async function decodeVerificationCheckpoint(input: Uint8Array, limits: VerificationLimits = defaultVerificationLimits): Promise<VerificationCursor> {
  if (!ArrayBuffer.isView(input) || !(input instanceof Uint8Array)) stale("Invalid checkpoint bytes");
  const length = Reflect.get(Uint8Array.prototype, "byteLength", input);
  assertWithinLimit("maxCheckpointBytes", length, limits);
  const bytes = new Uint8Array(input);
  let text = "";
  for (let i = 0; i < length; i += 4096) text += String.fromCharCode(...bytes.subarray(i, i + 4096));
  const prefix = text.startsWith(merkleMagic) ? merkleMagic : magic;
  if (!text.startsWith(prefix) || text[prefix.length + 64] !== "." || /[^ -~]/.test(text)) stale("Unknown or truncated verification checkpoint");
  const operationId = digest(text.slice(prefix.length, prefix.length + 64));
  const raw = text.slice(prefix.length + 65);
  if ((await sha256(ascii(prefix + raw))) !== operationId) stale("Checkpoint checksum mismatch");
  let fields: unknown;
  try {
    fields = JSON.parse(raw);
  } catch {
    stale("Malformed checkpoint");
  }
  if (!Array.isArray(fields) || fields.length !== (prefix === merkleMagic ? 12 : 11) || fields[0] !== 1) stale("Unsupported verification checkpoint");
  const [, partition, source, context, batch, start, end, key, position, previous, content] = fields;
  const batchIndex = integer(batch),
    replayFrom = integer(start),
    nextIndex = integer(end, maxIndex);
  if (nextIndex <= replayFrom || batchIndex > replayFrom || (batchIndex === 0n) !== (replayFrom === 0n) || (batchIndex === 0n) !== (previous === null))
    stale("Inconsistent checkpoint boundary");
  assertWithinLimit("maxBatchRecords", nextIndex - replayFrom, limits);
  if (typeof key !== "string" || !key.length || key.length % 2 || !/^[0-9a-f]+$/.test(key)) stale("Invalid checkpoint identity");
  assertWithinLimit("maxRecordBytes", key.length / 2, limits);
  const identityBytes = new Uint8Array(key.length / 2);
  for (let i = 0; i < identityBytes.length; i++) identityBytes[i] = Number.parseInt(key.slice(2 * i, 2 * i + 2), 16);
  if (position !== null && (!Array.isArray(position) || position.length !== 2)) stale("Invalid checkpoint position");
  const cursor: VerificationCursor = Object.freeze({
    schemaVersion: 1,
    partitionId: label(partition),
    sourceRef: label(source),
    contextHash: digest(context),
    batchIndex,
    replayFrom,
    nextIndex,
    lastIdentity: decodeRecordIdentity(identityBytes, limits),
    ...(position === null ? {} : { lastPosition: Object.freeze({ manifestRef: label(position[0]), position: integer(position[1]) }) }),
    previousOperationId: previous === null ? null : digest(previous),
    batchDigest: digest(content),
    ...(prefix === merkleMagic ? { merkle: await restoreSnapshot(fields[11], nextIndex) } : {}),
    operationId,
  });
  if (payload(cursor, limits) !== raw) stale("Noncanonical verification checkpoint");
  return cursor;
}
