import { HistoryError } from "./errors.js";
import { sha256, hex } from "./digest.js";

/** A host that enforces both bounds inside the decoder. Transport is independent of THAR. */
export interface ZstdAdapter {
  compress(data: Uint8Array, windowLog: number): Uint8Array;
  decompress(data: Uint8Array, outputBytes: number, windowLog: number): Uint8Array;
}
export interface TransportLimits {
  maxInputBytes: number;
  maxOutputBytes: number;
  windowLog: number;
  maxRatio: number;
}
const header = 46;
function check(options: TransportLimits, adapter?: ZstdAdapter): asserts adapter is ZstdAdapter {
  if (!adapter) throw new HistoryError("UNSUPPORTED_SCHEMA", "Zstd unavailable");
  if (
    ![options.maxInputBytes, options.maxOutputBytes, options.windowLog, options.maxRatio].every((x) => Number.isSafeInteger(x) && x > 0 && x <= 0xffffffff) ||
    options.windowLog < 10 ||
    options.windowLog > 30 ||
    options.maxRatio > 1024
  )
    throw new HistoryError("INVALID_LIMIT", "Invalid transport limits");
}
function bound(input: number, output: number, limits: TransportLimits) {
  if (!input || !output || input + header > limits.maxInputBytes || output > limits.maxOutputBytes || output > input * limits.maxRatio)
    throw new HistoryError("LIMIT_EXCEEDED", "Transport limit exceeded");
}
export async function wrapTransport(data: Uint8Array, limits: TransportLimits, adapter?: ZstdAdapter) {
  check(limits, adapter);
  if (!data.length || data.length > limits.maxOutputBytes) throw new HistoryError("LIMIT_EXCEEDED", "Invalid transport size");
  const payload = adapter.compress(data, limits.windowLog);
  bound(payload.length, data.length, limits);
  const bytes = new Uint8Array(header + payload.length),
    view = new DataView(bytes.buffer);
  bytes.set([84, 72, 90, 84, 1, 1]);
  view.setUint32(6, payload.length, true);
  view.setUint32(10, data.length, true);
  bytes.set(payload, header);
  const digest = await sha256(data);
  for (let i = 0; i < 32; i++) bytes[14 + i] = parseInt(digest.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
export async function unwrapTransport(bytes: Uint8Array, limits: TransportLimits, adapter?: ZstdAdapter) {
  check(limits, adapter);
  if (bytes.length < header || hex(bytes.subarray(0, 6)) !== "54485a540101") throw new HistoryError("UNSUPPORTED_SCHEMA", "Invalid transport header");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length),
    size = view.getUint32(10, true);
  const digest = hex(bytes.subarray(14, header));
  bound(bytes.length - header, size, limits);
  if (view.getUint32(6, true) !== bytes.length - header) throw new HistoryError("ARCHIVE_INTEGRITY_MISMATCH", "Invalid transport length");
  const data = adapter.decompress(bytes.subarray(header), size, limits.windowLog);
  if (data.length !== size || (await sha256(data)) !== digest) throw new HistoryError("ARCHIVE_INTEGRITY_MISMATCH", "Invalid transport contents");
  return data;
}
