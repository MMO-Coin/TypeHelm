import type { ReadonlyUint8Array } from "@solana/kit";
import { ProofError } from "./errors.js";
import { checkMetadataLength } from "./limits.js";
import type { BinaryMetadata, MetadataProfile } from "./types.js";

const utf8 = new TextDecoder("utf-8", { fatal: true });
const prefixBytes = 32;
// 0xff prevents a binary record from also being valid legacy UTF-8.
const marker = 0xff;

export function isU64(value: unknown): value is bigint {
  return typeof value === "bigint" && value >= 0n && value < 1n << 64n;
}

function invalid(reason: string): never {
  throw new ProofError("NON_CANONICAL_PROOF", reason);
}

export function encodeBinaryMetadata(value: BinaryMetadata): Uint8Array {
  if (value?.version !== 1 || !(value.payload instanceof Uint8Array)) invalid("Expected binary-v1 metadata");
  if (!isU64(value.sourceId) || !isU64(value.observationSequence) || !isU64(value.observedSlot)) invalid("Expected unsigned 64-bit observation fields");
  const size = prefixBytes + value.payload.length;
  checkMetadataLength(size);
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  bytes[0] = marker;
  bytes[1] = value.version;
  view.setUint32(4, value.payload.length, true);
  view.setBigUint64(8, value.sourceId, true);
  view.setBigUint64(16, value.observationSequence, true);
  view.setBigUint64(24, value.observedSlot, true);
  bytes.set(value.payload, prefixBytes);
  return bytes;
}

/** Select the schema out of band. No fallback after a failed decode. */
export function checkMetadata(bytes: ReadonlyUint8Array, profile: MetadataProfile): void {
  if (!(bytes instanceof Uint8Array)) invalid("Expected metadata bytes");
  checkMetadataLength(bytes.length);
  if (profile === "utf8") {
    try {
      // Validate without re-encoding, which could remove a leading BOM.
      utf8.decode(bytes);
    } catch {
      invalid("Metadata must be valid UTF-8");
    }
    return;
  }
  if (profile !== "binary-v1") throw new ProofError("INVALID_PROOF_FORMAT", "Unknown metadata profile");
  if (bytes[0] !== marker || bytes[1] !== 1 || bytes[2] !== 0 || bytes[3] !== 0) invalid("Invalid binary-v1 header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) !== bytes.length - prefixBytes) invalid("Invalid binary-v1 payload length");
}

export function decodeBinaryMetadata(bytes: ReadonlyUint8Array): BinaryMetadata {
  checkMetadata(bytes, "binary-v1");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    version: 1,
    sourceId: view.getBigUint64(8, true),
    observationSequence: view.getBigUint64(16, true),
    observedSlot: view.getBigUint64(24, true),
    payload: Uint8Array.from(bytes.subarray(prefixBytes)),
  };
}
